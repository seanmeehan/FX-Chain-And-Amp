import createWorkletPedal from "../fxModuleObjectConstructors/createWorkletPedal.js";

// "Bloom": ambient pad reverb. Swell fades notes in, the tail climbs an octave
// (shimmer) and/or drops one (sub) on every trip round the tank, and crush
// adds lo-fi grit. DSP is the "pad-reverb" processor in worklets/bassFX.worklet.js.
// Slider order is what presets store, so only ever append new sliders.
const bloom = createWorkletPedal({
  id: "pad-reverb-module",
  title: "bloom",
  colour: "#a9bedb",
  processor: "pad-reverb",
  sliders: [
    ["decay", 1, 30, 0.1, 8, "decay"],
    ["shimmer", 0, 1, 0.01, 0.4, "shimmer"],
    ["sub", 0, 1, 0.01, 0, "sub"],
    ["swell", 0, 1, 0.01, 0.5, "swell"],
    ["tone", 300, 12000, 1, 4000, "tone"],
    ["crush", 0, 1, 0.01, 0, "crush"],
    ["mix", 0, 1, 0.01, 0.5, "mix"],
  ],
});

export const padReverbFX = bloom.fx;
export const padReverbSwitch = bloom.switchButton;
