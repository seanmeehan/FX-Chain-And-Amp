# Amp / cab impulse responses

- `Allure_*.wav` — guitar cab IRs.
- `Bass_8x10_Synth.wav`, `Bass_4x10_Synth.wav` — bass cab IRs **synthesised** from a
  target frequency response (8x10 no-horn, 4x10 with horn), not captured from real cabs.
  Regenerate or tweak with `python3 tools/make_bass_irs.py assets/ampIRs`.
  Drop real bass cab IRs (48 kHz WAV) in here and add their names to `LOCAL_IRS` in
  `assets/modules/audioModulesAndComponents/IRConvolverAmpModule.js` to use them instead.
