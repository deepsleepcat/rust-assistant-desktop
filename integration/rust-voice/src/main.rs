use std::collections::HashMap;
use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 27831;
const DEFAULT_INTERVAL_MS: u64 = 150;
const BATCH_WINDOW: Duration = Duration::from_millis(900);
const PLAYBACK_COOLDOWN: Duration = Duration::from_secs(3);
const GLOBAL_PLAYBACK_COOLDOWN: Duration = Duration::from_millis(1_200);
const HOST: &str = "127.0.0.1";

#[derive(Debug)]
struct Config {
    port: u16,
    interval: Duration,
}

#[derive(Debug)]
struct Event {
    seq: i64,
    kind: String,
    // Kept as parsed protocol fields so malformed values are rejected consistently.
    _unit_id: i64,
    _team_id: i64,
    _attacker_team_id: i64,
    _frame: i64,
}

#[derive(Debug)]
struct PendingBatch {
    kind: String,
    count: u64,
    first_seen: Instant,
}

#[derive(Default)]
struct EventBatcher {
    last_seq: Option<i64>,
    pending: HashMap<String, PendingBatch>,
    last_played: HashMap<String, Instant>,
    last_any_played: Option<Instant>,
}

impl EventBatcher {
    fn ingest(&mut self, events: Vec<Event>, now: Instant) {
        if self.last_seq.is_none() {
            // Ignore events that were already waiting when the client started.
            self.last_seq = Some(events.last().map_or(0, |event| event.seq));
            return;
        }

        let mut cursor = self.last_seq.unwrap_or(0);
        for event in events {
            if event.seq <= cursor {
                continue;
            }
            cursor = event.seq;
            let kind = event.kind;
            let batch = self
                .pending
                .entry(kind.clone())
                .or_insert_with(|| PendingBatch {
                    kind,
                    count: 0,
                    first_seen: now,
                });
            batch.count = batch.count.saturating_add(1);
        }
        self.last_seq = Some(cursor);
    }

    fn retain_enabled(&mut self, mask: u8) {
        self.pending.retain(|kind, _| voice_enabled(mask, kind));
    }

    fn take_ready<F>(&mut self, now: Instant, has_sound: F) -> Option<PendingBatch>
    where
        F: Fn(&str) -> bool,
    {
        if self.last_any_played.map_or(false, |played| {
            now.saturating_duration_since(played) < GLOBAL_PLAYBACK_COOLDOWN
        }) {
            return None;
        }

        let mut ready: Vec<&PendingBatch> = self
            .pending
            .values()
            .filter(|batch| {
                has_sound(&batch.kind)
                    && now.saturating_duration_since(batch.first_seen) >= BATCH_WINDOW
                    && self.last_played.get(&batch.kind).map_or(true, |played| {
                        now.saturating_duration_since(*played) >= PLAYBACK_COOLDOWN
                    })
            })
            .collect();
        ready.sort_by(|a, b| {
            event_priority(&b.kind)
                .cmp(&event_priority(&a.kind))
                .then_with(|| a.first_seen.cmp(&b.first_seen))
                .then_with(|| a.kind.cmp(&b.kind))
        });

        let kind = ready.first()?.kind.clone();
        let batch = self.pending.remove(&kind)?;
        self.last_played.insert(kind, now);
        self.last_any_played = Some(now);
        Some(batch)
    }
}

fn event_priority(kind: &str) -> u8 {
    match kind {
        "enemy_damage" => 4,
        "enemy_spotted" => 3,
        "construction_complete" => 2,
        "unit_produced" => 1,
        _ => 0,
    }
}

fn usage() -> &'static str {
    "用法: rust-voice [--port N] [--interval-ms N]\n默认端口 27831，默认轮询间隔 150 ms。"
}

fn parse_config() -> Result<Config, String> {
    let mut port = DEFAULT_PORT;
    let mut interval_ms = DEFAULT_INTERVAL_MS;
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
            "--help" | "-h" => return Err(usage().to_string()),
            other => return Err(format!("未知参数: {other}\n{}", usage())),
        }
    }

    Ok(Config {
        port,
        interval: Duration::from_millis(interval_ms),
    })
}

fn parse_events(response: &str) -> Result<Vec<Event>, String> {
    let mut events = Vec::new();
    for (index, line) in response.lines().enumerate() {
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() != 6 {
            return Err(format!(
                "第 {} 行字段数为 {}，预期 6",
                index + 1,
                fields.len()
            ));
        }
        let number = |i: usize, label: &str| {
            fields[i]
                .parse::<i64>()
                .map_err(|_| format!("第 {} 行的 {label} 不是整数", index + 1))
        };
        let event = Event {
            seq: number(0, "seq")?,
            kind: fields[1].to_string(),
            _unit_id: number(2, "unitId")?,
            _team_id: number(3, "teamId")?,
            _attacker_team_id: number(4, "attackerTeamId")?,
            _frame: number(5, "frame")?,
        };
        if !matches!(
            event.kind.as_str(),
            "construction_complete" | "unit_produced" | "enemy_damage" | "enemy_spotted"
        ) {
            return Err(format!(
                "第 {} 行包含未知事件类型: {}",
                index + 1,
                event.kind
            ));
        }
        events.push(event);
    }
    events.sort_by_key(|event| event.seq);
    Ok(events)
}

fn sound_file(kind: &str) -> Option<&'static str> {
    match kind {
        "construction_complete" => Some("build_complete.wav"),
        "unit_produced" => Some("unit_produced.wav"),
        "enemy_damage" => Some("enemy_damage.wav"),
        "enemy_spotted" => Some("enemy_spotted.wav"),
        _ => None,
    }
}

struct Sounds {
    root: PathBuf,
    available: bool,
}

impl Sounds {
    fn load() -> Self {
        let root = PathBuf::from("assets");
        let files = [
            "build_complete.wav",
            "unit_produced.wav",
            "enemy_damage.wav",
            "enemy_spotted.wav",
        ];
        for file in files {
            if !root.join(file).is_file() {
                eprintln!(
                    "警告: 缺少声音文件 {}；对应事件将静默跳过",
                    root.join(file).display()
                );
            }
        }
        #[cfg(windows)]
        let available = true;
        #[cfg(not(windows))]
        let available = {
            eprintln!("提示: 当前系统不支持本程序的 WAV 播放（仅 Windows 支持）");
            false
        };
        Self { root, available }
    }

    fn has(&self, kind: &str) -> bool {
        sound_file(kind).map_or(false, |file| self.root.join(file).is_file())
    }

    fn play(&self, kind: &str) {
        if !self.available {
            return;
        }
        let Some(file) = sound_file(kind) else { return };
        let path = self.root.join(file);
        if path.is_file() {
            play_wav(&path);
        }
    }
}

#[cfg(windows)]
fn play_wav(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    const SND_FILENAME: u32 = 0x0002_0000;
    const SND_NODEFAULT: u32 = 0x0002;
    #[link(name = "winmm")]
    extern "system" {
        fn PlaySoundW(sound: *const u16, module: *mut std::ffi::c_void, flags: u32) -> i32;
    }
    // The path is NUL-terminated and remains alive for the duration of this call.
    // Synchronous playback keeps this process from cutting off its previous alert.
    let ok = unsafe {
        PlaySoundW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            SND_FILENAME | SND_NODEFAULT,
        )
    };
    if ok == 0 {
        eprintln!("警告: Windows 无法启动声音播放: {}", path.display());
    }
}

#[cfg(not(windows))]
fn play_wav(_path: &Path) {}

fn parse_voice_response(response: &str) -> Result<(u8, Vec<Event>), String> {
    let (header, rows) = response.split_once('\n').ok_or("缺少游戏内语音设置")?;
    let mask = header
        .strip_prefix("mask ")
        .and_then(|value| value.parse::<u8>().ok())
        .filter(|&value| value <= 15)
        .ok_or("游戏内语音设置无效")?;
    Ok((mask, parse_events(rows)?))
}

fn voice_enabled(mask: u8, kind: &str) -> bool {
    let bit = match kind {
        "enemy_spotted" => 1,
        "enemy_damage" => 2,
        "construction_complete" => 4,
        "unit_produced" => 8,
        _ => return false,
    };
    mask & bit != 0
}

fn poll(port: u16) -> Result<(u8, Vec<Event>), String> {
    let address: SocketAddr = format!("{HOST}:{port}")
        .parse()
        .expect("fixed loopback address");
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))
        .map_err(|error| format!("连接探针失败: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| format!("设置读取超时失败: {error}"))?;
    stream
        .write_all(b"voice events\n")
        .map_err(|error| format!("发送语音事件请求失败: {error}"))?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|error| format!("读取事件失败: {error}"))?;
    parse_voice_response(&response)
}

fn main() {
    let config = match parse_config() {
        Ok(config) => config,
        Err(message) => {
            eprintln!("参数错误: {message}");
            std::process::exit(2);
        }
    };

    let sounds = Sounds::load();
    println!(
        "正在轮询 {HOST}:{}，间隔 {} ms",
        config.port,
        config.interval.as_millis()
    );

    let mut batcher = EventBatcher::default();
    let mut consecutive_failures: u64 = 0;
    loop {
        match poll(config.port) {
            Ok((mask, events)) => {
                consecutive_failures = 0;
                let now = Instant::now();
                batcher.ingest(events, now);
                batcher.retain_enabled(mask);
                if let Some(batch) = batcher.take_ready(now, |kind| sounds.has(kind)) {
                    println!(
                        "合并 {} 个 {} 事件，播放一次固定音效",
                        batch.count, batch.kind
                    );
                    sounds.play(&batch.kind);
                }
            }
            Err(error) => {
                consecutive_failures += 1;
                batcher.pending.clear();
                if consecutive_failures == 1 || consecutive_failures % 10 == 0 {
                    eprintln!("探针轮询失败（连续第 {consecutive_failures} 次）: {error}");
                }
            }
        }
        thread::sleep(config.interval);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        parse_events, parse_voice_response, sound_file, voice_enabled, Event, EventBatcher,
        BATCH_WINDOW, GLOBAL_PLAYBACK_COOLDOWN, PLAYBACK_COOLDOWN,
    };
    use std::time::{Duration, Instant};

    fn event(seq: i64, kind: &str) -> Event {
        Event {
            seq,
            kind: kind.to_string(),
            _unit_id: seq,
            _team_id: 0,
            _attacker_team_id: -1,
            _frame: seq,
        }
    }

    #[test]
    fn startup_backlog_is_ignored_and_duplicate_sequences_are_deduplicated() {
        let start = Instant::now();
        let mut batcher = EventBatcher::default();
        batcher.ingest(
            vec![
                event(1, "construction_complete"),
                event(2, "construction_complete"),
            ],
            start,
        );
        assert!(batcher
            .take_ready(start + BATCH_WINDOW + Duration::from_millis(1), |_| true)
            .is_none());

        batcher.ingest(
            vec![
                event(2, "construction_complete"),
                event(3, "construction_complete"),
                event(4, "construction_complete"),
            ],
            start + Duration::from_millis(10),
        );
        let batch = batcher
            .take_ready(start + Duration::from_secs(1), |_| true)
            .unwrap();
        assert_eq!(batch.kind, "construction_complete");
        assert_eq!(batch.count, 2);
    }

    #[test]
    fn coalesces_a_burst_into_one_sound_batch() {
        let start = Instant::now();
        let mut batcher = EventBatcher::default();
        batcher.ingest(Vec::new(), start);
        batcher.ingest(
            vec![event(1, "unit_produced"), event(2, "unit_produced")],
            start + Duration::from_millis(20),
        );
        batcher.ingest(
            vec![event(3, "unit_produced")],
            start + Duration::from_millis(400),
        );

        assert!(batcher
            .take_ready(start + Duration::from_millis(919), |_| true)
            .is_none());
        let batch = batcher
            .take_ready(start + Duration::from_millis(920), |_| true)
            .unwrap();
        assert_eq!(batch.kind, "unit_produced");
        assert_eq!(batch.count, 3);
    }

    #[test]
    fn priority_and_cooldowns_avoid_overlapping_alerts() {
        let start = Instant::now();
        let mut batcher = EventBatcher::default();
        batcher.ingest(Vec::new(), start);
        batcher.ingest(
            vec![
                event(1, "unit_produced"),
                event(2, "construction_complete"),
                event(3, "enemy_spotted"),
                event(4, "enemy_damage"),
            ],
            start + Duration::from_millis(10),
        );

        let first_at = start + Duration::from_millis(910);
        assert_eq!(
            batcher.take_ready(first_at, |_| true).unwrap().kind,
            "enemy_damage"
        );
        assert!(batcher
            .take_ready(first_at + Duration::from_millis(1_199), |_| true)
            .is_none());
        let second = batcher
            .take_ready(first_at + GLOBAL_PLAYBACK_COOLDOWN, |_| true)
            .unwrap();
        assert_eq!(second.kind, "enemy_spotted");
        let third = batcher
            .take_ready(first_at + GLOBAL_PLAYBACK_COOLDOWN * 2, |_| true)
            .unwrap();
        assert_eq!(third.kind, "construction_complete");
        let fourth = batcher
            .take_ready(first_at + GLOBAL_PLAYBACK_COOLDOWN * 3, |_| true)
            .unwrap();
        assert_eq!(fourth.kind, "unit_produced");

        batcher.ingest(
            vec![event(5, "construction_complete")],
            first_at + GLOBAL_PLAYBACK_COOLDOWN * 3,
        );
        assert!(batcher
            .take_ready(
                first_at + GLOBAL_PLAYBACK_COOLDOWN * 3 + BATCH_WINDOW,
                |_| true
            )
            .is_none());
        let after_kind_cooldown = first_at + GLOBAL_PLAYBACK_COOLDOWN * 2 + PLAYBACK_COOLDOWN;
        assert_eq!(
            batcher
                .take_ready(after_kind_cooldown, |_| true)
                .unwrap()
                .kind,
            "construction_complete"
        );
    }

    #[test]
    fn events_without_a_matching_fixed_wav_do_not_block_available_sounds() {
        let start = Instant::now();
        let mut batcher = EventBatcher::default();
        batcher.ingest(Vec::new(), start);
        batcher.ingest(
            vec![event(1, "enemy_damage"), event(2, "unit_produced")],
            start,
        );

        let ready_at = start + BATCH_WINDOW;
        let batch = batcher
            .take_ready(ready_at, |kind| kind == "unit_produced")
            .unwrap();
        assert_eq!(batch.kind, "unit_produced");
    }

    #[test]
    fn parses_event_rows_and_sorts_by_sequence() {
        let events = parse_events(
            "2\tunit_produced\t20\t1\t-1\t200\n1\tconstruction_complete\t10\t1\t-1\t100\n3\tenemy_spotted\t30\t1\t-1\t300\n\n",
        )
        .unwrap();

        assert_eq!(events.len(), 3);
        assert_eq!(events[0].seq, 1);
        assert_eq!(events[0].kind, "construction_complete");
        assert_eq!(events[1].seq, 2);
        assert_eq!(events[1].kind, "unit_produced");
        assert_eq!(events[2].seq, 3);
        assert_eq!(events[2].kind, "enemy_spotted");
    }

    #[test]
    fn rejects_malformed_event_rows_and_unknown_kinds() {
        assert!(parse_events("1\tunit_produced\t4")
            .unwrap_err()
            .contains("字段数"));
        assert!(parse_events("1\tunit_produced\tbad\t1\t-1\t20")
            .unwrap_err()
            .contains("unitId"));
        assert!(parse_events("1\tunknown\t4\t1\t-1\t20")
            .unwrap_err()
            .contains("未知事件类型"));
    }

    #[test]
    fn reads_voice_settings_with_or_without_event_rows() {
        let (mask, events) =
            parse_voice_response("mask 1\n7\tenemy_spotted\t20\t1\t-1\t200\n").unwrap();
        assert_eq!(mask, 1);
        assert_eq!(events[0].kind, "enemy_spotted");
        assert!(parse_voice_response("mask 0\n").unwrap().1.is_empty());
        for invalid in ["", "mask 15", "mask 16\n", "mask bad\n", "{}"] {
            assert!(parse_voice_response(invalid).is_err());
        }
    }

    #[test]
    fn applies_the_four_voice_switches_independently() {
        let kinds = [
            "enemy_spotted",
            "enemy_damage",
            "construction_complete",
            "unit_produced",
        ];
        for (i, _) in kinds.iter().enumerate() {
            for (j, kind) in kinds.iter().enumerate() {
                assert_eq!(voice_enabled(1 << i, kind), i == j);
            }
        }
        assert!(!voice_enabled(15, "unknown"));
    }

    #[test]
    fn disabling_a_switch_drops_its_pending_batch_without_replaying_it() {
        let start = Instant::now();
        let mut batcher = EventBatcher::default();
        batcher.ingest(Vec::new(), start);
        batcher.ingest(
            vec![event(1, "enemy_spotted"), event(2, "unit_produced")],
            start,
        );
        batcher.retain_enabled(14);
        batcher.retain_enabled(15);
        let ready = start + BATCH_WINDOW;
        assert_eq!(
            batcher.take_ready(ready, |_| true).unwrap().kind,
            "unit_produced"
        );
        assert!(batcher
            .take_ready(ready + PLAYBACK_COOLDOWN, |_| true)
            .is_none());
    }

    #[test]
    fn maps_supported_event_kinds_to_fixed_wav_names() {
        assert_eq!(
            sound_file("construction_complete"),
            Some("build_complete.wav")
        );
        assert_eq!(sound_file("unit_produced"), Some("unit_produced.wav"));
        assert_eq!(sound_file("enemy_damage"), Some("enemy_damage.wav"));
        assert_eq!(sound_file("enemy_spotted"), Some("enemy_spotted.wav"));
        assert_eq!(sound_file("unknown"), None);
    }
}
