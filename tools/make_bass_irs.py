# Synthesises bass-cab impulse responses from a target magnitude response
# (minimum phase via the real cepstrum). Not captures of real cabs.
import numpy as np, scipy.signal as ss, scipy.io.wavfile as wav, sys
fs = 48000; N = 16384
f = np.fft.rfftfreq(N, 1/fs); f[0] = 1e-3
def resp(sos): return np.abs(ss.sosfreqz(sos, worN=f, fs=fs)[1])
def peak(f0, q, g):
    A = 10**(g/40); w = 2*np.pi*f0/fs; al = np.sin(w)/(2*q); c = np.cos(w)
    b = [1+al*A, -2*c, 1-al*A]; a = [1+al/A, -2*c, 1-al/A]
    return np.abs(ss.freqz(b, a, worN=f, fs=fs)[1])
def hp2(fc, q):
    w = 2*np.pi*fc/fs; al = np.sin(w)/(2*q); c = np.cos(w)
    return np.abs(ss.freqz([(1+c)/2, -(1+c), (1+c)/2], [1+al, -2*c, 1-al], worN=f, fs=fs)[1])
rng = np.random.default_rng(7)
def ripple(lo, hi, depth_db, n=14):
    r = np.zeros_like(f)
    for _ in range(n):
        fc = np.exp(rng.uniform(np.log(lo), np.log(hi))); bw = fc * rng.uniform(0.05, 0.15)
        r += rng.uniform(-1, 1) * depth_db * np.exp(-0.5*((f-fc)/bw)**2)
    return 10**(r/20)

def to_ir(mag, n_out=2048):
    logm = np.log(np.maximum(mag, 1e-6))
    cep = np.fft.irfft(logm, N)
    w = np.zeros(N); w[0] = 1; w[1:N//2] = 2; w[N//2] = 1
    h = np.fft.irfft(np.exp(np.fft.rfft(cep * w)), N)[:n_out]
    fade = 512; h[-fade:] *= 0.5*(1+np.cos(np.linspace(0, np.pi, fade)))
    return h / np.max(np.abs(h)) * 0.9

# 8x10, no horn: deep, big low-mid, woofers roll off ~4 kHz
m810 = (hp2(42, 1.1) * peak(85, 1.1, 3.5) * peak(250, 0.9, 1.5) * peak(480, 1.0, -3.5)
        * peak(1500, 1.4, 3.0) * resp(ss.butter(6, 3600, 'low', fs=fs, output='sos'))
        * ripple(1200, 6000, 2.5) )
# 4x10 with horn: tighter lows, presence bump, horn adds top above 4 kHz
woof = (hp2(52, 0.9) * peak(110, 1.0, 2.0) * peak(500, 0.9, -2.5) * peak(2300, 1.3, 3.0)
        * resp(ss.butter(4, 4200, 'low', fs=fs, output='sos')))
horn = 0.22 * resp(ss.butter(2, [3500, 11000], 'band', fs=fs, output='sos'))
m410 = (woof + horn) * ripple(1500, 9000, 2.0)

for name, m in [('Bass_8x10_Synth', m810), ('Bass_4x10_Synth', m410)]:
    h = to_ir(m)
    wav.write(f'{sys.argv[1]}/{name}.wav', fs, (h * (2**31 - 1)).astype(np.int32))
    H = np.abs(np.fft.rfft(h, N)); H /= H[np.argmin(abs(f-1000))]
    print(name, ' '.join(f'{fr}Hz:{20*np.log10(H[np.argmin(abs(f-fr))]):+.1f}' for fr in [30,50,80,120,250,500,1000,2000,3000,5000,8000,12000]))
