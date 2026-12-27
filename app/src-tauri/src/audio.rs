//! What's playing on the computer, as frequency bands, for scenes that react to music. Windows hands
//! a copy of the speakers' signal to anyone who asks (WASAPI loopback), the same source Wallpaper
//! Engine uses. Nothing is stored or sent anywhere: samples are turned into band levels and dropped.
//! Capture only runs while a player keeps asking, and stops a few seconds after the last request.
#![cfg_attr(not(windows), allow(dead_code))]

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Bands per channel; shaders also want 32 and 16, which the player averages down from these.
pub const BANDS: usize = 64;
const FFT: usize = 1024;
/// How much of a band's level is left after each analysis, so bars fall instead of flicker.
const DECAY: f32 = 0.82;

struct Shared {
    levels: [[f32; BANDS]; 2],
    asked: Option<Instant>,
    running: bool,
}

static STATE: Mutex<Shared> = Mutex::new(Shared { levels: [[0.0; BANDS]; 2], asked: None, running: false });

/// The latest levels, left then right, 0 to 1. Starts capture if it isn't running.
pub fn spectrum() -> Vec<f32> {
    let mut s = STATE.lock().unwrap();
    s.asked = Some(Instant::now());
    if !s.running && capture::SUPPORTED {
        s.running = std::thread::Builder::new().name("backdrop-audio".into()).spawn(capture::run).is_ok();
    }
    s.levels.iter().flatten().copied().collect()
}

fn wanted() -> bool {
    STATE.lock().unwrap().asked.is_some_and(|t| t.elapsed() < Duration::from_secs(5))
}

fn stopped() {
    let mut s = STATE.lock().unwrap();
    s.running = false;
    s.levels = [[0.0; BANDS]; 2];
}

/// In-place radix-2 FFT of `FFT` points.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let angle = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (angle.cos(), angle.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let (tr, ti) = (re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr);
                (re[b], im[b]) = (re[a] - tr, im[a] - ti);
                re[a] += tr;
                im[a] += ti;
                (cr, ci) = (cr * wr - ci * wi, cr * wi + ci * wr);
            }
        }
        len <<= 1;
    }
}

/// Feeds interleaved audio in and publishes levels every time enough has arrived.
struct Analyzer {
    channels: usize,
    buffers: [Vec<f32>; 2],
    hann: [f32; FFT],
    bands: [std::ops::Range<usize>; BANDS],
}

impl Analyzer {
    fn new(rate: u32, channels: usize) -> Self {
        // The window and band edges stay fixed for the lifetime of the audio device.
        let hann = std::array::from_fn(|i| {
            0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (FFT - 1) as f32).cos()
        });
        let rate = rate.max(1) as f32;
        let top = (rate / 2.0).min(18_000.0);
        let hz_per_bin = rate / FFT as f32;
        let edge = |b: usize| 40.0 * (top / 40.0).powf(b as f32 / BANDS as f32) / hz_per_bin;
        let bands = std::array::from_fn(|b| {
            let first = (edge(b).floor() as usize).min(FFT / 2 - 1);
            let last = (edge(b + 1).ceil() as usize).clamp(first + 1, FFT / 2);
            first..last
        });
        let buffers = [Vec::with_capacity(FFT * 2), Vec::with_capacity(if channels > 1 { FFT * 2 } else { 0 })];
        Self { channels: channels.max(1), buffers, hann, bands }
    }

    fn analyze(&self, samples: &[f32]) -> [f32; BANDS] {
        // Still publish the silent result so the previous levels decay normally.
        if samples.iter().all(|&s| s == 0.0) {
            return [0.0; BANDS];
        }
        let mut re = std::array::from_fn::<_, FFT, _>(|i| samples[i] * self.hann[i]);
        let mut im = [0f32; FFT];
        fft(&mut re, &mut im);
        std::array::from_fn(|b| {
            let peak = self.bands[b].clone().map(|i| re[i] * re[i] + im[i] * im[i]).fold(0.0, f32::max).sqrt();
            // Decibels, with -60 dB as silence. A full-scale sine under the window peaks near FFT / 4.
            let db = 20.0 * (peak / (FFT as f32 / 4.0)).max(1e-6).log10();
            ((db + 60.0) / 60.0).clamp(0.0, 1.0)
        })
    }

    fn push(&mut self, interleaved: impl Iterator<Item = f32>) {
        for (i, s) in interleaved.enumerate() {
            match i % self.channels {
                0 => self.buffers[0].push(s),
                1 => self.buffers[1].push(s),
                _ => {}
            }
        }
        // Half overlap. A mono device feeds both sides from one transform.
        let mut start = 0;
        let channels = self.channels.min(2);
        let ready = self.buffers[channels - 1].len();
        while start + FFT <= ready {
            let left = self.analyze(&self.buffers[0][start..start + FFT]);
            let right = if channels == 1 { left } else { self.analyze(&self.buffers[1][start..start + FFT]) };
            publish([left, right]);
            start += FFT / 2;
        }
        // A packet can span multiple windows. Shift the remaining samples just once.
        for b in &mut self.buffers[..channels] {
            b.drain(..start);
        }
    }
}

fn publish(fresh: [[f32; BANDS]; 2]) {
    let mut s = STATE.lock().unwrap();
    for (old, new) in s.levels.iter_mut().zip(fresh) {
        for (o, n) in old.iter_mut().zip(new) {
            *o = n.max(*o * DECAY);
        }
    }
}

#[cfg(windows)]
mod capture {
    use super::*;
    use crate::log;
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};

    pub const SUPPORTED: bool = true;
    /// 200 ms, in the 100 ns units WASAPI counts in.
    const BUFFER: i64 = 2_000_000;

    /// Runs capture until nobody wants it. Devices come and go, so a failure just tries again.
    pub fn run() {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let mut logged = false;
            while wanted() {
                match listen() {
                    Ok(()) => break,
                    Err(e) => {
                        if !logged {
                            log(format!("no audio for scenes: {e}"));
                            logged = true;
                        }
                        std::thread::sleep(Duration::from_secs(2));
                    }
                }
            }
            CoUninitialize();
        }
        stopped();
    }

    unsafe fn listen() -> windows::core::Result<()> {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = devices.GetDefaultAudioEndpoint(eRender, eConsole)?;
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        let format = client.GetMixFormat()?;
        let (channels, rate, bits, align) = {
            let f = &*format;
            (f.nChannels as usize, f.nSamplesPerSec, f.wBitsPerSample, f.nBlockAlign as usize)
        };
        let opened = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, BUFFER, 0, format, None);
        CoTaskMemFree(Some(format as *const _));
        opened?;
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        let mut analyzer = Analyzer::new(rate, channels);
        let mut heard = std::time::Instant::now();
        while wanted() {
            std::thread::sleep(Duration::from_millis(10));
            let mut waiting = capture.GetNextPacketSize()?;
            // Loopback delivers nothing at all while nothing plays, so the levels fall from here
            // instead of staying where the music stopped.
            if waiting > 0 {
                heard = std::time::Instant::now();
            } else if heard.elapsed() > Duration::from_millis(50) {
                publish([[0.0; BANDS]; 2]);
            }
            while waiting > 0 {
                let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0u32, 0u32);
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                let samples = frames as usize * channels;
                if silent || data.is_null() {
                    analyzer.push(std::iter::repeat_n(0.0, samples));
                } else if bits == 32 && align == channels * 4 {
                    // The shared-mode mix format is 32-bit float on every current Windows.
                    analyzer.push(std::slice::from_raw_parts(data as *const f32, samples).iter().copied());
                } else if bits == 16 && align == channels * 2 {
                    analyzer.push(std::slice::from_raw_parts(data as *const i16, samples).iter().map(|s| *s as f32 / 32768.0));
                }
                capture.ReleaseBuffer(frames)?;
                waiting = capture.GetNextPacketSize()?;
            }
        }
        client.Stop()?;
        Ok(())
    }
}

#[cfg(not(windows))]
mod capture {
    pub const SUPPORTED: bool = false;
    pub fn run() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f32, rate: f32) -> Vec<f32> {
        (0..FFT).map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / rate).sin()).collect()
    }

    fn loudest(levels: &[f32; BANDS]) -> usize {
        levels.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap().0
    }

    #[test]
    fn a_tone_lands_in_the_right_band() {
        for rate in [44_100, 48_000, 96_000] {
            let analyzer = Analyzer::new(rate, 2);
            let levels = |hz| analyzer.analyze(&tone(hz, rate as f32));
            let low = loudest(&levels(100.0));
            let mid = loudest(&levels(1_000.0));
            let high = loudest(&levels(10_000.0));
            assert!(low < mid && mid < high, "{low} {mid} {high}");
            assert!(levels(1_000.0)[mid] > 0.8);
        }
    }

    #[test]
    fn silence_is_zero_and_nothing_overflows() {
        let a = Analyzer::new(48_000, 2);
        assert!(a.analyze(&[0.0; FFT]).iter().all(|v| *v == 0.0));
        let loud = vec![10.0; FFT];
        assert!(a.analyze(&loud).iter().all(|v| (0.0..=1.0).contains(v)));
    }

    #[test]
    fn mono_packets_share_the_transform_and_keep_overlap() {
        let mut a = Analyzer::new(48_000, 1);
        let samples = tone(1_000.0, 48_000.0);
        a.push(samples[..123].iter().copied());
        a.push(samples[123..].iter().chain(&samples).copied());
        assert_eq!(a.buffers[0], samples[FFT / 2..]);
        assert!(a.buffers[1].is_empty());
        let [left, right] = STATE.lock().unwrap().levels;
        assert_eq!(left, right);
        assert!(left[loudest(&left)] > 0.8);
        a.push(std::iter::repeat_n(0.0, FFT));
        let peak = loudest(&left);
        assert!(STATE.lock().unwrap().levels[0][peak] < left[peak]);
    }

    #[test]
    fn splits_interleaved_channels() {
        let mut a = Analyzer::new(48_000, 2);
        a.push([1.0, 2.0, 3.0, 4.0].into_iter());
        assert_eq!(a.buffers, [vec![1.0, 3.0], vec![2.0, 4.0]]);
        // Surround channels past the front two are ignored.
        let mut a = Analyzer::new(48_000, 3);
        a.push([1.0, 2.0, 9.0].into_iter());
        assert_eq!(a.buffers, [vec![1.0], vec![2.0]]);
    }
}
