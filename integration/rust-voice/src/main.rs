use std::collections::VecDeque;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 27831;
const DEFAULT_INTERVAL_MS: u64 = 150;
const HOST: &str = "127.0.0.1";
const MAX_RESPONSE_BYTES: u64 = 1024 * 1024;
const BATCH_WINDOW: Duration = Duration::from_millis(250);
const GLOBAL_PLAYBACK_COOLDOWN: Duration = Duration::from_millis(1_200);
const POST_PLAYBACK_GAP: Duration = Duration::from_millis(300);
const NORMAL_MAX_AGE: Duration = Duration::from_millis(1_800);
const CROWDED_WINDOW: Duration = Duration::from_millis(1_000);
const CROWDED_THRESHOLD: usize = 8;
const CROWDED_DURATION: Duration = Duration::from_secs(8);
const CROWDED_GAP: Duration = Duration::from_secs(5);
const LEGACY_MAX_MASK: u8 = 127;

const PCM_RATE: usize = 24_000;
const MAX_WAV_BYTES: u64 = 1024 * 1024;
const MAX_CLIP_SECONDS: usize = 5;
const MAX_ALERT_SAMPLES: usize = PCM_RATE * 6;
const CLIP_GAP_SAMPLES: usize = PCM_RATE * 35 / 1_000;
const PCM_PEAK_LIMIT: i16 = 4_096;

const CATEGORIES: &[&str] = &[
    "land",
    "air",
    "sea",
    "amphibious",
    "building",
    "experimental",
    "experimental_land",
    "experimental_air",
    "experimental_sea",
    "experimental_amphibious",
    "experimental_building",
    "other",
    "mixed",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum VoicePack {
    Gemini,
    Steam,
}

#[derive(Debug)]
struct Config {
    port: u16,
    interval: Duration,
    pack: VoicePack,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
enum Kind {
    EnemySpotted = 1,
    EnemyDamage = 2,
    ConstructionComplete = 4,
    UnitProduced = 8,
    UnitDestroyed = 16,
    EnemyDestroyed = 32,
    AttackWave = 64, // Wire compatibility only; never playable.
}

impl Kind {
    const ALL: [Self; 7] = [
        Self::EnemySpotted,
        Self::EnemyDamage,
        Self::ConstructionComplete,
        Self::UnitProduced,
        Self::UnitDestroyed,
        Self::EnemyDestroyed,
        Self::AttackWave,
    ];

    fn name(self) -> &'static str {
        match self {
            Self::EnemySpotted => "enemy_spotted",
            Self::EnemyDamage => "enemy_damage",
            Self::ConstructionComplete => "construction_complete",
            Self::UnitProduced => "unit_produced",
            Self::UnitDestroyed => "unit_destroyed",
            Self::EnemyDestroyed => "enemy_destroyed",
            Self::AttackWave => "attack_wave",
        }
    }

    fn legacy_wav(self) -> Option<&'static str> {
        match self {
            Self::ConstructionComplete => Some("build_complete.wav"),
            Self::UnitProduced => Some("unit_produced.wav"),
            Self::EnemyDamage => Some("enemy_damage.wav"),
            Self::EnemySpotted => Some("enemy_spotted.wav"),
            _ => None,
        }
    }

    fn priority(self) -> u8 {
        match self {
            Self::AttackWave => 0,
            Self::EnemyDamage => 6,
            Self::UnitDestroyed => 5,
            Self::EnemySpotted => 4,
            Self::EnemyDestroyed => 3,
            Self::ConstructionComplete => 2,
            Self::UnitProduced => 1,
        }
    }

    fn enabled(self, mask: u8) -> bool {
        self != Self::AttackWave && mask & self as u8 != 0
    }

    fn index(self) -> usize {
        match self {
            Self::EnemySpotted => 0,
            Self::EnemyDamage => 1,
            Self::ConstructionComplete => 2,
            Self::UnitProduced => 3,
            Self::UnitDestroyed => 4,
            Self::EnemyDestroyed => 5,
            Self::AttackWave => 6,
        }
    }

    fn cooldown(self) -> Duration {
        match self {
            Self::EnemySpotted => Duration::from_secs(10),
            Self::EnemyDamage => Duration::from_secs(6),
            Self::UnitDestroyed => Duration::from_secs(6),
            Self::EnemyDestroyed => Duration::from_secs(6),
            Self::ConstructionComplete => Duration::from_secs(3),
            Self::UnitProduced => Duration::from_secs(3),
            Self::AttackWave => Duration::ZERO,
        }
    }

    fn crowded_allowed(self) -> bool {
        matches!(
            self,
            Self::EnemyDamage | Self::UnitDestroyed | Self::EnemySpotted
        )
    }
}

#[derive(Debug)]
struct Event {
    seq: i64,
    kind: Kind,
    unit_key: Option<String>,
    category: Option<&'static str>,
}

#[derive(Debug)]
struct PendingBatch {
    event: Event,
    count: u64,
    first_seen: Instant,
}

impl PendingBatch {
    fn merge(&mut self, event: Event) {
        self.count = self.count.saturating_add(1);
        if self.event.unit_key != event.unit_key {
            self.event.unit_key = None;
        }
        if self.event.category != event.category {
            self.event.category = None;
        }
    }
}

#[derive(Default)]
struct EventBatcher {
    last_seq: Option<i64>,
    pending: Vec<PendingBatch>,
    next_playback: Option<Instant>,
    last_played: [Option<Instant>; 7],
    recent_events: VecDeque<Instant>,
    crowded_until: Option<Instant>,
}

impl EventBatcher {
    fn ingest(&mut self, mask: u8, events: Vec<Event>, now: Instant) {
        self.expire(now);
        self.pending.retain(|batch| batch.event.kind.enabled(mask));
        let Some(mut cursor) = self.last_seq else {
            // Ignore what was already queued before startup or during a disconnected session.
            self.last_seq = Some(events.last().map_or(0, |event| event.seq));
            return;
        };

        for event in events {
            if event.seq <= cursor {
                continue;
            }
            cursor = event.seq;
            if event.kind.enabled(mask) {
                self.recent_events.push_back(now);
                self.enqueue(event, now);
            }
        }
        self.last_seq = Some(cursor);
        while let Some(front) = self.recent_events.front() {
            if now.saturating_duration_since(*front) >= CROWDED_WINDOW {
                self.recent_events.pop_front();
            } else {
                break;
            }
        }
        if self.recent_events.len() >= CROWDED_THRESHOLD {
            self.crowded_until = Some(now + CROWDED_DURATION);
        }
    }

    fn enqueue(&mut self, event: Event, now: Instant) {
        if let Some(batch) = self
            .pending
            .iter_mut()
            .find(|batch| batch.event.kind == event.kind)
        {
            batch.merge(event);
            return;
        }
        self.pending.push(PendingBatch {
            event,
            count: 1,
            first_seen: now,
        });
    }

    fn expire(&mut self, now: Instant) {
        self.pending
            .retain(|batch| now.saturating_duration_since(batch.first_seen) < NORMAL_MAX_AGE);
    }

    fn disconnect(&mut self) {
        self.last_seq = None;
        self.pending.clear();
        self.last_played = [None; 7];
        self.recent_events.clear();
        self.crowded_until = None;
    }

    fn playback_finished(&mut self, at: Instant) {
        self.next_playback = self.next_playback.max(Some(at + POST_PLAYBACK_GAP));
    }

    fn take_ready<T>(
        &mut self,
        now: Instant,
        mut load: impl FnMut(&Event) -> Option<T>,
    ) -> Option<(PendingBatch, T)> {
        self.expire(now);
        if self.next_playback.is_some_and(|next| now < next) {
            return None;
        }
        let crowded = self.crowded_until.is_some_and(|until| now < until);

        loop {
            let (index, _) = self
                .pending
                .iter()
                .enumerate()
                .filter(|(_, batch)| {
                    let kind = batch.event.kind;
                    let ready = kind == Kind::EnemyDamage
                        || now.saturating_duration_since(batch.first_seen) >= BATCH_WINDOW;
                    let cooled = self.last_played[kind.index()].is_none_or(|at| {
                        now.saturating_duration_since(at) >= kind.cooldown()
                    });
                    let allowed = !crowded || kind.crowded_allowed();
                    ready && cooled && allowed
                })
                .max_by(|(_, a), (_, b)| {
                    a.event
                        .kind
                        .priority()
                        .cmp(&b.event.kind.priority())
                        .then_with(|| a.event.seq.cmp(&b.event.seq))
                })?;
            let batch = self.pending.remove(index);
            if let Some(sound) = load(&batch.event) {
                let kind = batch.event.kind;
                self.last_played[kind.index()] = Some(now);
                self.next_playback = Some(
                    now + if crowded {
                        CROWDED_GAP
                    } else {
                        GLOBAL_PLAYBACK_COOLDOWN
                    },
                );
                return Some((batch, sound));
            }
        }
    }
}

fn usage() -> &'static str {
    "用法: rust-voice [--port N] [--interval-ms N] [--pack gemini|steam]\n默认端口 27831，默认轮询间隔 150 ms，默认语音包 gemini。"
}

fn parse_config() -> Result<Config, String> {
    let mut port = DEFAULT_PORT;
    let mut interval_ms = DEFAULT_INTERVAL_MS;
    let mut pack = VoicePack::Gemini;
    let mut args = env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--port 后需要端口号".to_string())?;
                let parsed: u16 = value
                    .parse()
                    .map_err(|_| format!("无效端口号: {value}（范围 1–65535）"))?;
                if parsed == 0 {
                    return Err("无效端口号: 0（范围 1–65535）".to_string());
                }
                port = parsed;
            }
            "--interval-ms" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--interval-ms 后需要毫秒数".to_string())?;
                interval_ms = value
                    .parse()
                    .map_err(|_| format!("无效轮询间隔: {value}（必须是正整数）"))?;
                if interval_ms == 0 {
                    return Err("无效轮询间隔: 0（必须大于 0）".to_string());
                }
            }
            "--pack" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--pack 后需要语音包名称（gemini 或 steam）".to_string())?;
                pack = match value.as_str() {
                    "gemini" => VoicePack::Gemini,
                    "steam" => VoicePack::Steam,
                    other => return Err(format!("未知语音包: {other}（可选 gemini 或 steam）")),
                };
            }
            "--help" | "-h" => return Err(usage().to_string()),
            other => return Err(format!("未知参数: {other}\n{}", usage())),
        }
    }

    Ok(Config {
        port,
        interval: Duration::from_millis(interval_ms),
        pack,
    })
}

fn safe_unit_key(key: &str) -> bool {
    if key.is_empty()
        || key == "-"
        || key.len() > 128
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return false;
    }
    // These are Windows device names even with a .wav extension.
    let reserved = key.to_ascii_uppercase();
    let bytes = reserved.as_bytes();
    !matches!(reserved.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(bytes.len() == 4
            && matches!(&bytes[..3], b"COM" | b"LPT")
            && bytes[3].is_ascii_digit())
}

fn parse_voice_response(response: &str) -> Result<(u8, Vec<Event>), String> {
    let (header, rows) = response.split_once('\n').ok_or("缺少游戏内语音设置")?;
    let mask = header
        .trim_end_matches('\r')
        .strip_prefix("mask ")
        .and_then(|value| value.parse::<u8>().ok())
        .filter(|&value| value <= LEGACY_MAX_MASK)
        .ok_or("游戏内语音设置无效")?;
    let mut events = Vec::new();
    for (index, line) in rows.lines().enumerate() {
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.splitn(10, '\t').collect();
        let row = index + 2;
        if !matches!(fields.len(), 6 | 9) {
            return Err(format!("第 {row} 行字段数错误，预期 6 或 9"));
        }
        let number = |i: usize, label: &str| {
            fields[i]
                .parse::<i64>()
                .map_err(|_| format!("第 {row} 行的 {label} 不是整数"))
        };
        let kind = Kind::ALL
            .into_iter()
            .find(|kind| kind.name() == fields[1])
            .ok_or_else(|| format!("第 {row} 行包含未知事件类型"))?;
        let seq = number(0, "seq")?;
        number(2, "unitId")?;
        number(3, "teamId")?;
        number(4, "attackerTeamId")?;
        number(5, "frame")?;
        if fields.len() == 9 {
            let value = fields[8]
                .parse::<u64>()
                .map_err(|_| format!("第 {row} 行的 value 不是非负整数"))?;
            if kind != Kind::AttackWave && value != 0 {
                return Err(format!("第 {row} 行的 value 与事件类型不符"));
            }
        }
        // Retired waves still advance the sequence cursor, but carry no playback metadata.
        let (unit_key, category) = if fields.len() == 9 && kind != Kind::AttackWave {
            (
                safe_unit_key(fields[6]).then(|| fields[6].to_owned()),
                CATEGORIES
                    .iter()
                    .copied()
                    .find(|&category| category == fields[7]),
            )
        } else {
            (None, None)
        };
        events.push(Event {
            seq,
            kind,
            unit_key,
            category,
        });
    }
    events.sort_by_key(|event| event.seq);
    Ok((mask, events))
}

#[derive(Default)]
struct Probe {
    legacy: bool,
}

impl Probe {
    fn poll(
        &mut self,
        mut request: impl FnMut(&[u8]) -> Result<String, String>,
    ) -> Result<(u8, Vec<Event>), String> {
        if !self.legacy {
            let response = request(b"voice events v2\n")?;
            let unknown_command = response
                .trim()
                .strip_prefix('{')
                .and_then(|body| body.strip_suffix('}'))
                .and_then(|body| body.split_once(':'))
                .is_some_and(|(key, value)| {
                    key.trim() == "\"error\"" && value.trim() == "\"unknown command\""
                });
            if !unknown_command {
                return parse_voice_response(&response);
            }
            self.legacy = true;
        }
        parse_voice_response(&request(b"voice events\n")?)
    }
}

fn request_events(port: u16, command: &[u8]) -> Result<String, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))
        .map_err(|error| format!("连接探针失败: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| format!("设置读取超时失败: {error}"))?;
    stream
        .write_all(command)
        .map_err(|error| format!("发送语音事件请求失败: {error}"))?;
    let mut response = String::new();
    stream
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_string(&mut response)
        .map_err(|error| format!("读取事件失败: {error}"))?;
    if response.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("语音响应超出大小限制".into());
    }
    Ok(response)
}

fn status_item(batch: &PendingBatch) -> String {
    format!(
        "{},{},{},{}",
        batch.event.kind.name(),
        batch.event.unit_key.as_deref().unwrap_or("-"),
        batch.event.category.unwrap_or("-"),
        batch.count
    )
}

fn status_line(playing: Option<&str>, pending: &[PendingBatch]) -> String {
    let mut line = String::from("voice state ");
    line.push_str(playing.unwrap_or("-"));
    for batch in pending {
        line.push('|');
        line.push_str(&status_item(batch));
    }
    line
}

fn send_status(port: u16, line: &str) {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    if let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(250)) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
        if stream.write_all(line.as_bytes()).is_ok()
            && stream.write_all(b"\n").is_ok()
            && stream.flush().is_ok()
        {
            let mut response = [0u8; 16];
            let _ = stream.read(&mut response);
        }
    }
}

fn read_clip(root: &Path, relative: &Path) -> Option<Vec<i16>> {
    let path = root.join(relative).canonicalize().ok()?;
    // Even an otherwise valid name must not follow a link outside the asset root.
    if !path.starts_with(root) || !path.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_WAV_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let clip = decode_pcm(&bytes)?;
    if relative.starts_with("voice") || relative.starts_with("voice-gemini") {
        trim_voice_padding(clip)
    } else {
        Some(clip)
    }
}

fn trim_voice_padding(mut clip: Vec<i16>) -> Option<Vec<i16>> {
    // The synthesizer adds long silences to both ends of each WAV. Keep a
    // margin around the audible span and never remove pauses inside the phrase.
    const EDGE_FLOOR: u16 = 16;
    const EDGE_MARGIN: usize = PCM_RATE * 60 / 1_000;
    let audible = |&sample: &i16| sample.unsigned_abs() > EDGE_FLOOR;
    let start = clip.iter().position(audible)?.saturating_sub(EDGE_MARGIN);
    let end = (clip.iter().rposition(audible)? + 1 + EDGE_MARGIN).min(clip.len());
    clip.copy_within(start..end, 0);
    clip.truncate(end - start);
    Some(clip)
}

fn load_alert(
    event: &Event,
    pack: VoicePack,
    mut load: impl FnMut(&Path) -> Option<Vec<i16>>,
) -> Option<Vec<u8>> {
    if event.kind == Kind::AttackWave {
        return None;
    }
    let category = event.category.filter(|name| CATEGORIES.contains(name));
    let unit = event
        .unit_key
        .as_deref()
        .filter(|key| safe_unit_key(key));

    if pack == VoicePack::Gemini {
        // The Gemini pack ships complete sentences, so one clip is played as-is:
        // exact unit phrase, then category phrase, then the generic event phrase.
        let mut gemini = |folder: &str, name: &str| {
            load(
                Path::new("voice-gemini")
                    .join(folder)
                    .join(event.kind.name())
                    .join(format!("{name}.wav"))
                    .as_path(),
            )
        };
        let clip = unit
            .and_then(|key| gemini("unit", key))
            .or_else(|| category.and_then(|name| gemini("category", name)))
            .or_else(|| {
                load(
                    Path::new("voice-gemini")
                        .join("event")
                        .join(format!("{}.wav", event.kind.name()))
                        .as_path(),
                )
            })?;
        return quiet_wav(&[&clip]);
    }

    let mut clip = |folder: &str, name: &str| {
        load(
            Path::new("voice")
                .join(folder)
                .join(format!("{name}.wav"))
                .as_path(),
        )
    };

    if let Some(prefix) = clip("event", event.kind.name()) {
        if let Some(unit) = event
            .unit_key
            .as_deref()
            .filter(|key| safe_unit_key(key))
            .and_then(|key| clip("unit", key))
        {
            if let Some(wav) = quiet_wav(&[&prefix, &unit]) {
                return Some(wav);
            }
        }
        if let Some(category) = category.and_then(|name| clip("category", name)) {
            if let Some(wav) = quiet_wav(&[&prefix, &category]) {
                return Some(wav);
            }
        }
        if event.kind == Kind::EnemyDamage || event.kind.legacy_wav().is_none() {
            return quiet_wav(&[&prefix]);
        }
    }
    let legacy = load(Path::new(event.kind.legacy_wav()?))?;
    quiet_wav(&[&legacy])
}

fn decode_pcm(bytes: &[u8]) -> Option<Vec<i16>> {
    fn u16_at(bytes: &[u8], offset: usize) -> Option<u16> {
        Some(u16::from_le_bytes(
            bytes.get(offset..offset + 2)?.try_into().ok()?,
        ))
    }
    fn u32_at(bytes: &[u8], offset: usize) -> Option<u32> {
        Some(u32::from_le_bytes(
            bytes.get(offset..offset + 4)?.try_into().ok()?,
        ))
    }
    if bytes.len() as u64 > MAX_WAV_BYTES
        || bytes.get(..4)? != b"RIFF"
        || u32_at(bytes, 4)? as usize != bytes.len().checked_sub(8)?
        || bytes.get(8..12)? != b"WAVE"
    {
        return None;
    }

    let (mut rate, mut data) = (None, None);
    let mut offset = 12;
    while offset < bytes.len() {
        let tag = bytes.get(offset..offset + 4)?;
        let size = u32_at(bytes, offset + 4)? as usize;
        let start = offset + 8;
        let end = start.checked_add(size)?;
        let chunk = bytes.get(start..end)?;
        offset = end.checked_add(size % 2)?;
        if offset > bytes.len() {
            return None;
        }
        match tag {
            b"fmt " => {
                let sample_rate = u32_at(chunk, 4)?;
                if rate.is_some()
                    || !(size == 16 || (size == 18 && u16_at(chunk, 16)? == 0))
                    || u16_at(chunk, 0)? != 1 // PCM
                    || u16_at(chunk, 2)? != 1 // mono
                    || !(8_000..=48_000).contains(&sample_rate)
                    || u32_at(chunk, 8)? != sample_rate * 2
                    || u16_at(chunk, 12)? != 2
                    || u16_at(chunk, 14)? != 16
                {
                    return None;
                }
                rate = Some(sample_rate as usize);
            }
            b"data" => {
                if data.is_some() || size == 0 || size & 1 != 0 {
                    return None;
                }
                data = Some(chunk);
            }
            _ => {}
        }
    }
    let (rate, data) = (rate?, data?);
    if data.len() / 2 > rate * MAX_CLIP_SECONDS {
        return None;
    }
    let samples: Vec<i16> = data
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    if rate == PCM_RATE {
        return Some(samples);
    }
    // Normalize clip rates (including the legacy 22.05 kHz file) before concatenation.
    let len = (samples.len() * PCM_RATE).div_ceil(rate);
    Some(
        (0..len)
            .map(|index| {
                let (source, fraction) =
                    (index * rate / PCM_RATE, (index * rate % PCM_RATE) as i32);
                let a = i32::from(samples[source]);
                let b = i32::from(samples.get(source + 1).copied().unwrap_or(samples[source]));
                (a + (b - a) * fraction / PCM_RATE as i32) as i16
            })
            .collect(),
    )
}

fn quiet_wav(parts: &[&[i16]]) -> Option<Vec<u8>> {
    if parts.is_empty() || parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    let len =
        parts.iter().map(|part| part.len()).sum::<usize>() + (parts.len() - 1) * CLIP_GAP_SAMPLES;
    if len > MAX_ALERT_SAMPLES {
        return None;
    }
    // Apply one gain to the entire alert. Assets already below the limit
    // keep their level; legacy clips get attenuated without clipping.
    let peak = parts
        .iter()
        .flat_map(|part| part.iter())
        .map(|&sample| i32::from(sample).abs())
        .max()?;
    let limit = i32::from(PCM_PEAK_LIMIT);
    let divisor = peak.max(limit);
    let mut wav = Vec::with_capacity(44 + len * 2);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + len as u32 * 2).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes());
    wav.extend_from_slice(&[1, 0, 1, 0]); // PCM, mono
    wav.extend_from_slice(&(PCM_RATE as u32).to_le_bytes());
    wav.extend_from_slice(&(PCM_RATE as u32 * 2).to_le_bytes());
    wav.extend_from_slice(&[2, 0, 16, 0]); // block align, bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(len as u32 * 2).to_le_bytes());
    for (index, part) in parts.iter().enumerate() {
        if index != 0 {
            wav.resize(wav.len() + CLIP_GAP_SAMPLES * 2, 0);
        }
        for &sample in *part {
            let quiet = (i32::from(sample) * limit / divisor) as i16;
            wav.extend_from_slice(&quiet.to_le_bytes());
        }
    }
    Some(wav)
}

#[cfg(windows)]
fn play_wav(wav: Vec<u8>) {
    const SND_MEMORY: u32 = 0x0004;
    const SND_NODEFAULT: u32 = 0x0002;
    #[link(name = "winmm")]
    extern "system" {
        fn PlaySoundW(sound: *const u16, module: *mut std::ffi::c_void, flags: u32) -> i32;
    }
    // Synchronous: the generated RIFF buffer stays alive until PlaySoundW returns.
    let ok = unsafe {
        PlaySoundW(
            wav.as_ptr().cast(),
            std::ptr::null_mut(),
            SND_MEMORY | SND_NODEFAULT,
        )
    };
    if ok == 0 {
        eprintln!("警告: Windows 无法播放语音缓冲区");
    }
}

#[cfg(not(windows))]
fn play_wav(_wav: Vec<u8>) {}

fn main() {
    let config = match parse_config() {
        Ok(config) => config,
        Err(message) => {
            eprintln!("参数错误: {message}");
            std::process::exit(2);
        }
    };
    let assets = fs::canonicalize("assets").ok();
    if assets.is_none() {
        eprintln!("警告: 缺少 assets 目录，语音将静默跳过");
    }
    if !cfg!(windows) {
        eprintln!("提示: 当前系统不支持本程序的 WAV 播放（仅 Windows 支持）");
    }
    println!(
        "正在轮询 {HOST}:{}，间隔 {} ms",
        config.port,
        config.interval.as_millis()
    );

    let mut probe = Probe::default();
    let mut batcher = EventBatcher::default();
    let mut playback: Option<thread::JoinHandle<Instant>> = None;
    let mut current_status: Option<String> = None;
    let mut last_status = String::from("voice state -");
    let mut last_status_at: Option<Instant> = None;
    let mut consecutive_failures: u64 = 0;
    loop {
        match probe.poll(|command| request_events(config.port, command)) {
            Ok((mask, events)) => {
                consecutive_failures = 0;
                let now = Instant::now();
                batcher.ingest(mask, events, now);
                if playback
                    .as_ref()
                    .is_some_and(thread::JoinHandle::is_finished)
                {
                    if let Ok(finished) = playback.take().unwrap().join() {
                        batcher.playback_finished(finished);
                    }
                    current_status = None;
                }
                // Keep polling while a single synchronous player is busy. The player has
                // no backlog of its own: any next alert is picked from fresh batches only.
                if playback.is_none() && cfg!(windows) {
                    if let Some(root) = &assets {
                        if let Some((batch, wav)) = batcher.take_ready(now, |event| {
                            load_alert(event, config.pack, |path| read_clip(root, path))
                        }) {
                            println!("播放 {}（{} 条事件）", batch.event.kind.name(), batch.count);
                            current_status = Some(status_item(&batch));
                            playback = Some(thread::spawn(move || {
                                play_wav(wav);
                                Instant::now()
                            }));
                        }
                    }
                }
            }
            Err(error) => {
                consecutive_failures += 1;
                batcher.disconnect();
                if consecutive_failures == 1 || consecutive_failures.is_multiple_of(10) {
                    eprintln!("探针轮询失败（连续第 {consecutive_failures} 次）: {error}");
                }
            }
        }
        let line = status_line(current_status.as_deref(), &batcher.pending);
        let now = Instant::now();
        if line != last_status
            || last_status_at.is_none_or(|at| now.saturating_duration_since(at) >= Duration::from_secs(2))
        {
            send_status(config.port, &line);
            last_status = line;
            last_status_at = Some(now);
        }
        thread::sleep(config.interval);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(seq: i64, kind: Kind, key: Option<&str>, category: Option<&'static str>) -> Event {
        Event {
            seq,
            kind,
            unit_key: key.map(str::to_owned),
            category,
        }
    }

    fn started(at: Instant) -> EventBatcher {
        let mut batcher = EventBatcher::default();
        batcher.ingest(63, vec![event(1, Kind::EnemyDamage, None, None)], at);
        batcher
    }

    fn ready(batcher: &mut EventBatcher, at: Instant) -> Option<PendingBatch> {
        batcher
            .take_ready(at, |_| Some(()))
            .map(|(batch, ())| batch)
    }

    // Fake each available clip with a distinct sample, then inspect the rendered PCM.
    fn render_with(event: &Event, pack: VoicePack, clips: &[(&str, i16)]) -> Option<Vec<i16>> {
        let wav = load_alert(event, pack, |path| {
            clips
                .iter()
                .find(|(name, _)| path == Path::new(name))
                .map(|(_, marker)| vec![*marker])
        })?;
        Some(
            decode_pcm(&wav)?
                .into_iter()
                .filter(|&sample| sample != 0)
                .collect(),
        )
    }

    fn render(event: &Event, clips: &[(&str, i16)]) -> Option<Vec<i16>> {
        render_with(event, VoicePack::Steam, clips)
    }

    #[test]
    fn parses_both_row_formats_and_six_playable_switches() {
        let (mask, events) = parse_voice_response(concat!(
            "mask 63\r\n",
            "8\tenemy_destroyed\t4\t2\t1\t300\r\n",
            "7\tunit_produced\t3\t1\t-1\t300\tTank_5-a\tland\t0\r\n"
        ))
        .unwrap();
        assert_eq!(mask, 63);
        assert_eq!(
            events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            [7, 8]
        );
        assert_eq!(events[0].unit_key.as_deref(), Some("Tank_5-a"));
        assert_eq!(events[0].category, Some("land"));
        assert_eq!(events[1].kind, Kind::EnemyDestroyed);
        assert_eq!(events[1].category, None);
        assert!(parse_voice_response("mask 0\n").unwrap().1.is_empty());
        for (i, _) in Kind::ALL.iter().enumerate() {
            for (j, kind) in Kind::ALL.iter().enumerate() {
                assert_eq!(kind.enabled(1 << i), i == j && *kind != Kind::AttackWave);
            }
        }
    }

    #[test]
    fn rejects_bad_headers_shapes_and_values() {
        for invalid in [
            "",
            "mask 128\n",
            "mask 15",
            "{}",
            "mask -1\n",
            "mask 0\n1\tunit_produced\t1\t1\t-1\t2\t-\n",
            "mask 0\n1\tunknown\t1\t1\t-1\t2\n",
            "mask 0\n1\tunit_produced\tbad\t1\t-1\t2\n",
            "mask 0\n1\tunit_produced\t1\t1\tbad\t2\n",
            "mask 0\n1\tunit_produced\t1\t1\t-1\tbad\n",
            "mask 0\n1\tunit_produced\t1\t1\t-1\t2\t-\t-\t1\n",
            "mask 0\n1\tattack_wave\t1\t1\t-1\t2\t-\t-\t-1\n",
        ] {
            assert!(parse_voice_response(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn only_explicit_unknown_command_downgrades_and_caches() {
        let mut probe = Probe::default();
        for response in [
            "mask bad\n",
            "{\"error\":\"probe busy\"}",
            "{\"note\":\"unknown command\"}",
        ] {
            assert!(probe
                .poll(|command| {
                    assert_eq!(command, b"voice events v2\n");
                    Ok(response.into())
                })
                .is_err());
        }
        assert!(probe
            .poll(|command| {
                assert_eq!(command, b"voice events v2\n");
                Err("timeout".into())
            })
            .is_err());
        let mut requests = Vec::new();
        let mut old_probe = |command: &[u8]| {
            requests.push(command.to_vec());
            if command == b"voice events v2\n" {
                Ok(" { \"error\" : \"unknown command\" }\r\n".into())
            } else {
                Ok("mask 15\n".into())
            }
        };
        assert_eq!(probe.poll(&mut old_probe).unwrap().0, 15);
        assert_eq!(probe.poll(&mut old_probe).unwrap().0, 15);
        assert_eq!(
            requests,
            [
                b"voice events v2\n".to_vec(),
                b"voice events\n".to_vec(),
                b"voice events\n".to_vec()
            ]
        );
    }

    #[test]
    fn unsafe_packet_fields_cannot_select_paths() {
        for key in [
            "-", "", "../tank", "a/b", "a\\b", "C:foo", "tank.wav", "坦克", "tank ", "nUl", "COM1",
            "lPt9",
        ] {
            assert!(!safe_unit_key(key), "{key}");
            let (_, rows) = parse_voice_response(&format!(
                "mask 8\n1\tunit_produced\t2\t1\t-1\t3\t{key}\t../air\t0\n"
            ))
            .unwrap();
            assert!(rows[0].unit_key.is_none());
            assert!(rows[0].category.is_none());
        }
        assert!(!safe_unit_key(&"x".repeat(129)));
        assert!(safe_unit_key("Tank_5-a"));
        let mut injected = event(1, Kind::UnitProduced, Some("../tank"), Some("../air"));
        assert!(load_alert(&injected, VoicePack::Steam, |path| {
            assert!([
                Path::new("voice/event/unit_produced.wav"),
                Path::new("unit_produced.wav")
            ]
            .contains(&path));
            Some(vec![8])
        })
        .is_some());
        injected.unit_key = Some("Tank_5-a".into());
        assert!(render(
            &injected,
            &[
                ("voice/event/unit_produced.wav", 1),
                ("voice/unit/Tank_5-a.wav", 2)
            ]
        )
        .is_some());
    }

    #[test]
    fn coalesces_units_to_common_category_or_generic_but_preserves_separate_alerts() {
        let start = Instant::now();
        let mut batcher = started(start);
        let produced = Kind::UnitProduced;
        batcher.ingest(
            127,
            vec![
                event(1, produced, None, None),
                event(2, produced, Some("tank"), Some("land")),
            ],
            start,
        );
        batcher.ingest(
            127,
            vec![
                event(2, produced, None, None),
                event(3, produced, Some("jeep"), Some("land")),
            ],
            start + Duration::from_millis(150),
        );
        assert!(ready(
            &mut batcher,
            start + BATCH_WINDOW - Duration::from_millis(1)
        )
        .is_none());
        let first = ready(&mut batcher, start + BATCH_WINDOW).unwrap();
        assert_eq!(first.count, 2);
        assert_eq!(first.event.unit_key, None);
        assert_eq!(first.event.category, Some("land"));
        let later = start + BATCH_WINDOW + produced.cooldown();
        batcher.ingest(
            127,
            vec![event(4, produced, Some("bomber"), Some("air"))],
            later,
        );
        assert_eq!(
            ready(&mut batcher, later + BATCH_WINDOW)
                .unwrap()
                .event
                .unit_key
                .as_deref(),
            Some("bomber")
        );
        let burst = later + BATCH_WINDOW + produced.cooldown();
        batcher.ingest(
            127,
            vec![
                event(5, produced, Some("tank"), Some("land")),
                event(6, produced, Some("bomber"), Some("air")),
            ],
            burst,
        );
        let mixed = ready(&mut batcher, burst + BATCH_WINDOW).unwrap();
        assert_eq!(mixed.count, 2);
        assert_eq!(mixed.event.category, None);
        assert_eq!(mixed.event.unit_key, None);
    }

    #[test]
    fn coalescing_distinct_instances_of_one_type_preserves_the_name() {
        let start = Instant::now();
        let mut batcher = started(start);
        let (mask, events) = parse_voice_response(concat!(
            "mask 127\n",
            "2\tunit_produced\t81\t0\t-1\t42\ttank\tland\t0\n",
            "3\tunit_produced\t82\t0\t-1\t43\ttank\tland\t0\n",
        ))
        .unwrap();
        batcher.ingest(mask, events, start);
        let batch = ready(&mut batcher, start + BATCH_WINDOW).unwrap();
        assert_eq!(batch.count, 2);
        assert_eq!(batch.event.unit_key.as_deref(), Some("tank"));
        assert_eq!(batch.event.category, Some("land"));
    }

    #[test]
    fn merges_hits_from_same_burst_and_respects_damage_cooldown() {
        let at = Instant::now();
        let mut batcher = started(at);
        let (mask, events) = parse_voice_response(concat!(
            "mask 63\n",
            "3\tenemy_damage\t82\t0\t2\t43\ttank\tland\t0\n",
            "2\tenemy_damage\t81\t0\t1\t42\ttank\tland\t0\n",
        ))
        .unwrap();
        batcher.ingest(mask, events, at);
        let first = ready(&mut batcher, at).unwrap();
        assert_eq!((first.event.seq, first.count), (2, 2));
        assert!(batcher.pending.is_empty());
        let near = at + Kind::EnemyDamage.cooldown() - Duration::from_millis(500);
        batcher.ingest(63, vec![event(4, Kind::EnemyDamage, None, None)], near);
        assert!(ready(
            &mut batcher,
            at + Kind::EnemyDamage.cooldown() - Duration::from_millis(1)
        )
        .is_none());
        let second = ready(&mut batcher, at + Kind::EnemyDamage.cooldown()).unwrap();
        assert_eq!(second.event.seq, 4);
    }

    #[test]
    fn legacy_waves_are_silent_with_or_without_numbers() {
        let at = Instant::now();
        let mut batcher = started(at);
        let (mask, events) = parse_voice_response(concat!(
            "mask 127\n",
            "3\tattack_wave\t-1\t1\t2\t301\t-\texperimental_air\t102\n",
            "4\tattack_wave\t-1\t1\t2\t302\t-\t-\t0\n",
            "2\tattack_wave\t-1\t1\t2\t300\n",
            "5\tenemy_damage\t9\t1\t2\t303\n",
        ))
        .unwrap();
        assert_eq!(mask, 127);
        assert_eq!(events.len(), 4);
        for wave in &events[..3] {
            assert_eq!(wave.kind, Kind::AttackWave);
            assert!(load_alert(wave, VoicePack::Steam, |_| panic!(
                "a retired wave must not load audio"
            ))
            .is_none());
            assert!(load_alert(wave, VoicePack::Gemini, |_| panic!(
                "a retired wave must not load audio"
            ))
            .is_none());
        }
        batcher.ingest(mask, events, at);
        assert_eq!(batcher.pending.len(), 1);
        let batch = ready(&mut batcher, at).unwrap();
        assert_eq!(batch.event.kind, Kind::EnemyDamage);
        assert_eq!(batch.event.seq, 5);
        assert!(batcher.pending.is_empty());
    }

    #[test]
    fn bounds_pending_batches_and_drops_stale_disabled_or_disconnected_alerts() {
        let start = Instant::now();
        let mut batcher = started(start);
        for seq in 2..6 {
            let at = start + BATCH_WINDOW * seq as u32;
            batcher.ingest(127, vec![event(seq, Kind::UnitProduced, None, None)], at);
        }
        assert_eq!(batcher.pending.len(), 1);
        assert_eq!(batcher.pending[0].event.seq, 2);
        assert_eq!(batcher.pending[0].count, 4);
        let burst = start + NORMAL_MAX_AGE + BATCH_WINDOW * 5;
        let damage = |seq| event(seq, Kind::EnemyDamage, None, None);
        batcher.ingest(63, (6..12).map(damage).collect(), burst);
        assert_eq!(batcher.pending.len(), 1);
        let batch = ready(&mut batcher, burst).unwrap();
        assert_eq!((batch.event.seq, batch.count), (6, 6));
        let expired = burst + NORMAL_MAX_AGE;
        assert!(ready(&mut batcher, expired).is_none());
        batcher.ingest(63, vec![damage(12)], expired);
        batcher.ingest(63 & !(Kind::EnemyDamage as u8), vec![damage(13)], expired);
        batcher.ingest(63, vec![damage(13)], expired);
        assert!(batcher.pending.is_empty());
        batcher.ingest(63, vec![damage(14)], expired);
        batcher.disconnect();
        batcher.ingest(63, vec![damage(1)], expired);
        assert!(batcher.pending.is_empty());
        batcher.ingest(63, vec![damage(2)], expired);
        assert_eq!(ready(&mut batcher, expired).unwrap().event.seq, 2);
    }

    #[test]
    fn a_long_alert_leaves_a_silent_gap_before_the_next_hit() {
        let start = Instant::now();
        let mut batcher = started(start);
        let damage = |seq| event(seq, Kind::EnemyDamage, None, None);
        batcher.ingest(63, vec![damage(2)], start);
        assert!(ready(&mut batcher, start).is_some());
        let finished = start + Duration::from_secs(2);
        batcher.playback_finished(finished);
        let next = finished + POST_PLAYBACK_GAP;
        batcher.ingest(
            63,
            vec![damage(3)],
            next - Duration::from_millis(500),
        );
        assert!(ready(&mut batcher, next - Duration::from_millis(1)).is_none());
        assert!(ready(&mut batcher, next).is_none());
        let cooled = start + Kind::EnemyDamage.cooldown();
        batcher.ingest(63, vec![damage(4)], cooled - Duration::from_millis(400));
        assert!(ready(&mut batcher, cooled - Duration::from_millis(1)).is_none());
        assert_eq!(ready(&mut batcher, cooled).unwrap().event.seq, 4);
    }

    #[test]
    fn merges_spotted_burst_into_single_batch_with_count() {
        let start = Instant::now();
        let mut batcher = started(start);
        let events = (2..12)
            .map(|seq| event(seq, Kind::EnemySpotted, Some("tank"), Some("land")))
            .collect();
        batcher.ingest(63, events, start);
        assert_eq!(batcher.pending.len(), 1);
        let batch = ready(&mut batcher, start + BATCH_WINDOW).unwrap();
        assert_eq!(batch.count, 10);
        assert_eq!(batch.event.unit_key.as_deref(), Some("tank"));
        assert_eq!(batch.event.category, Some("land"));
    }

    #[test]
    fn per_kind_cooldown_suppresses_repeated_alerts() {
        let start = Instant::now();
        let mut batcher = started(start);
        let spotted = |seq| event(seq, Kind::EnemySpotted, Some("tank"), Some("land"));
        batcher.ingest(63, vec![spotted(2)], start);
        assert!(ready(&mut batcher, start + BATCH_WINDOW).is_some());
        let played_at = start + BATCH_WINDOW;
        let mid = played_at + GLOBAL_PLAYBACK_COOLDOWN + Duration::from_millis(100);
        batcher.ingest(63, vec![spotted(3)], mid);
        assert!(ready(&mut batcher, mid).is_none());
        let just_before = played_at + Kind::EnemySpotted.cooldown() - Duration::from_millis(500);
        batcher.ingest(63, vec![spotted(4)], just_before);
        assert!(ready(
            &mut batcher,
            played_at + Kind::EnemySpotted.cooldown() - Duration::from_millis(1)
        )
        .is_none());
        let allowed = played_at + Kind::EnemySpotted.cooldown();
        assert_eq!(ready(&mut batcher, allowed).unwrap().event.seq, 4);
    }

    #[test]
    fn crowded_mode_suppresses_low_priority_and_enforces_gap() {
        let start = Instant::now();
        let mut batcher = started(start);
        let produced = (2..10)
            .map(|seq| event(seq, Kind::UnitProduced, Some("tank"), Some("land")))
            .collect();
        batcher.ingest(127, produced, start);
        assert!(ready(&mut batcher, start + BATCH_WINDOW).is_none());

        let first_at = start + Duration::from_millis(100);
        batcher.ingest(127, vec![event(10, Kind::EnemyDamage, None, None)], first_at);
        let first = ready(&mut batcher, first_at).unwrap();
        assert_eq!(first.event.kind, Kind::EnemyDamage);

        let gap_end = first_at + CROWDED_GAP;
        let near = gap_end - Duration::from_millis(500);
        batcher.ingest(
            127,
            vec![event(11, Kind::EnemySpotted, Some("tank"), Some("land"))],
            near,
        );
        assert!(ready(&mut batcher, gap_end - Duration::from_millis(1)).is_none());
        let second = ready(&mut batcher, gap_end).unwrap();
        assert_eq!(second.event.kind, Kind::EnemySpotted);

        let recovered_at = gap_end + CROWDED_GAP;
        batcher.ingest(
            127,
            vec![event(12, Kind::UnitProduced, Some("tank"), Some("land"))],
            recovered_at - Duration::from_millis(500),
        );
        assert!(ready(&mut batcher, recovered_at).unwrap().event.kind == Kind::UnitProduced);
    }

    #[test]
    fn disconnect_clears_spam_state() {
        let start = Instant::now();
        let mut batcher = started(start);
        let events = (2..12)
            .map(|seq| event(seq, Kind::EnemySpotted, Some("tank"), Some("land")))
            .collect();
        batcher.ingest(63, events, start);
        assert!(batcher.crowded_until.is_some());
        assert!(ready(&mut batcher, start + BATCH_WINDOW).is_some());
        assert!(batcher.last_played[Kind::EnemySpotted.index()].is_some());
        batcher.disconnect();
        assert!(batcher.last_played.iter().all(Option::is_none));
        assert!(batcher.recent_events.is_empty());
        assert!(batcher.crowded_until.is_none());
        assert!(batcher.pending.is_empty());
    }

    #[test]
    fn missing_audio_does_not_consume_cooldown_or_block_other_events() {
        let start = Instant::now();
        let mut batcher = started(start);
        batcher.ingest(
            63,
            vec![
                event(2, Kind::UnitProduced, None, None),
                event(3, Kind::EnemyDamage, None, None),
            ],
            start,
        );
        assert!(batcher.take_ready::<()>(start, |_| None).is_none());
        assert_eq!(
            ready(&mut batcher, start + BATCH_WINDOW)
                .unwrap()
                .event
                .kind,
            Kind::UnitProduced
        );
    }

    #[test]
    fn selects_unit_then_category_then_legacy_or_new_prefix() {
        let produced = event(2, Kind::UnitProduced, Some("tank"), Some("land"));
        let all = [
            ("voice/event/unit_produced.wav", 1),
            ("voice/category/land.wav", 2),
            ("voice/unit/tank.wav", 3),
            ("unit_produced.wav", 4),
        ];
        assert_eq!(render(&produced, &all), Some(vec![1, 3]));
        assert_eq!(render(&produced, &all[..2]), Some(vec![1, 2]));
        assert_eq!(render(&produced, &all[1..]), Some(vec![4]));
        assert_eq!(render(&produced, &all[..1]), None);
        for (kind, path) in [
            (Kind::UnitDestroyed, "voice/event/unit_destroyed.wav"),
            (Kind::EnemyDestroyed, "voice/event/enemy_destroyed.wav"),
        ] {
            assert_eq!(
                render(&event(2, kind, None, None), &[(path, 1)]),
                Some(vec![1])
            );
        }
    }

    #[test]
    fn gemini_pack_plays_one_complete_sentence_with_unit_then_category_then_generic() {
        let produced = event(2, Kind::UnitProduced, Some("tank"), Some("land"));
        let clips = [
            ("voice-gemini/event/unit_produced.wav", 1),
            ("voice-gemini/category/unit_produced/land.wav", 2),
            ("voice-gemini/unit/unit_produced/tank.wav", 3),
        ];
        assert_eq!(
            render_with(&produced, VoicePack::Gemini, &clips),
            Some(vec![3])
        );
        assert_eq!(
            render_with(&produced, VoicePack::Gemini, &clips[..2]),
            Some(vec![2])
        );
        assert_eq!(
            render_with(&produced, VoicePack::Gemini, &clips[..1]),
            Some(vec![1])
        );
        assert_eq!(render_with(&produced, VoicePack::Gemini, &[]), None);

        let built = event(
            3,
            Kind::ConstructionComplete,
            Some("landFactory"),
            Some("building"),
        );
        assert_eq!(
            render_with(
                &built,
                VoicePack::Gemini,
                &[
                    ("voice-gemini/category/construction_complete/building.wav", 5),
                    ("voice-gemini/unit/construction_complete/landFactory.wav", 6),
                ]
            ),
            Some(vec![6])
        );
        assert_eq!(
            render_with(
                &built,
                VoicePack::Gemini,
                &[("voice-gemini/category/construction_complete/building.wav", 5)]
            ),
            Some(vec![5])
        );

        let injected = event(4, Kind::EnemySpotted, Some("../tank"), Some("land"));
        assert_eq!(
            render_with(
                &injected,
                VoicePack::Gemini,
                &[
                    ("voice-gemini/unit/enemy_spotted/../tank.wav", 1),
                    ("voice-gemini/category/enemy_spotted/land.wav", 2),
                ]
            ),
            Some(vec![2])
        );
    }

    #[test]
    fn damage_uses_current_phrase_even_without_a_victim_label() {
        let damage = event(2, Kind::EnemyDamage, None, None);
        let clips = [("voice/event/enemy_damage.wav", 1), ("enemy_damage.wav", 2)];
        assert_eq!(render(&damage, &clips), Some(vec![1]));
        assert_eq!(render(&damage, &clips[1..]), Some(vec![2]));
    }

    #[test]
    fn caps_every_clip_and_legacy_fallback_at_one_eighth_full_scale() {
        let full = [i16::MIN, i16::MAX, 0];
        let wav = quiet_wav(&[&full, &full]).unwrap();
        let decoded = decode_pcm(&wav).unwrap();
        assert_eq!(&decoded[..3], &[-PCM_PEAK_LIMIT, PCM_PEAK_LIMIT - 1, 0]);
        assert_eq!(&decoded[3..3 + CLIP_GAP_SAMPLES], vec![0; CLIP_GAP_SAMPLES]);
        assert_eq!(&decoded[3 + CLIP_GAP_SAMPLES..], &decoded[..3]);
        for kind in Kind::ALL
            .into_iter()
            .filter(|kind| kind.legacy_wav().is_some())
        {
            let wav = load_alert(&event(2, kind, None, None), VoicePack::Steam, |path| {
                (Some(path) == kind.legacy_wav().map(Path::new)).then(|| full.to_vec())
            })
            .unwrap();
            assert_eq!(
                decode_pcm(&wav).unwrap(),
                [-PCM_PEAK_LIMIT, PCM_PEAK_LIMIT - 1, 0]
            );
        }
    }

    #[test]
    fn keeps_quiet_samples_unchanged_and_attenuates_louder_samples_uniformly() {
        let quiet = [1_000, -2_000, 4_000];
        assert_eq!(decode_pcm(&quiet_wav(&[&quiet]).unwrap()).unwrap(), quiet);
        let loud = [8_192];
        let decoded = decode_pcm(&quiet_wav(&[&quiet, &loud]).unwrap()).unwrap();
        assert_eq!(&decoded[..3], &[500, -1_000, 2_000]);
        assert_eq!(decoded[3 + CLIP_GAP_SAMPLES], PCM_PEAK_LIMIT);
    }

    #[test]
    fn trims_only_excess_padding_around_voice_and_keeps_internal_pauses() {
        let margin = PCM_RATE * 60 / 1_000;
        let mut clip = vec![4; margin + 7];
        clip.extend([100, 0, 0, -100]);
        clip.extend(vec![-4; margin + 9]);
        let trimmed = trim_voice_padding(clip.clone()).unwrap();
        assert_eq!(trimmed, clip[7..clip.len() - 9]);
        assert_eq!(trim_voice_padding(vec![20, 0, -20]).unwrap(), [20, 0, -20]);
        assert!(trim_voice_padding(vec![0, -4, 4]).is_none());
    }

    #[test]
    fn handles_legacy_sample_rate_and_rejects_malformed_or_unsupported_wav() {
        let mut wav = quiet_wav(&[&[2_000; 147]]).unwrap();
        wav[24..28].copy_from_slice(&22_050_u32.to_le_bytes());
        wav[28..32].copy_from_slice(&44_100_u32.to_le_bytes());
        assert_eq!(decode_pcm(&wav).unwrap(), vec![2_000; 160]);
        let mut padded = wav.clone();
        padded.splice(12..12, *b"JUNK\x01\0\0\0x\0");
        let size = (padded.len() - 8) as u32;
        padded[4..8].copy_from_slice(&size.to_le_bytes());
        assert_eq!(decode_pcm(&padded), decode_pcm(&wav));
        for (at, byte) in [
            (0, b'X'),
            (4, 0),
            (20, 3),
            (22, 2),
            (24, 0),
            (32, 4),
            (34, 8),
            (40, 0xff),
        ] {
            let mut invalid = wav.clone();
            invalid[at] = byte;
            assert!(decode_pcm(&invalid).is_none(), "byte {at}");
        }
        assert!(decode_pcm(&wav[..wav.len() - 1]).is_none());
        let overlong = vec![0; PCM_RATE * MAX_CLIP_SECONDS + 1];
        assert!(decode_pcm(&quiet_wav(&[&overlong]).unwrap()).is_none());
        assert!(quiet_wav(&[&overlong, &overlong]).is_none());
    }
}
