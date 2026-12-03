import SliderParameters from "../audioModulesAndComponents/sliderParameters.js";
import ButtonSwitch from "../audioModulesAndComponents/buttonSwitch.js";
import WorkletFXModule from "../fxModuleObjectConstructors/workletFXModule.js";

// Each slider spec: [workletParam, min, max, step, default, label]
// Slider order is what presets store, so only ever append new sliders.
function createWorkletPedal({ id, title, colour, processor, sliders }) {
  const container = document.getElementById(id);
  if (sliders.length > 3) container.classList.add("fx-module-dense");
  const controls = sliders.map(
    ([name, min, max, step, value, label]) =>
      new SliderParameters(name, min, max, step, value, label, container)
  );

  const initial = {};
  controls.forEach((c) => (initial[c.name] = c.value));
  const fx = new WorkletFXModule(id, title, colour, processor, initial);

  controls.forEach((c) => {
    c.sliderElement.addEventListener("input", () => fx.setParameter(c.name, c.value));
  });

  const switchButton = new ButtonSwitch((state) => {
    if (!state) fx.disconnect();
  }, container);

  return { fx, switchButton };
}

// OCD-style overdrive (Fulltone OCD / OBNE Fault territory).
// 3-band active EQ after the clipper, and a blend for keeping clean lows.
const ocd = createWorkletPedal({
  id: "ocd-drive-module",
  title: "OCD drive",
  colour: "#b5651d",
  processor: "ocd-drive",
  sliders: [
    ["drive", 0, 10, 0.01, 5, "drive"],
    ["bass", -15, 15, 0.1, 0, "bass"],
    ["mid", -15, 15, 0.1, 0, "mid"],
    ["treble", -15, 15, 0.1, 0, "treble"],
    ["level", -40, 12, 0.1, -6, "level"],
    ["blend", 0, 1, 0.01, 1, "blend"],
  ],
});

// Bass fuzz with a clean, low-passed sub path underneath (Haunt-style use).
const bassFuzz = createWorkletPedal({
  id: "bass-fuzz-module",
  title: "bass fuzz",
  colour: "#4b2e83",
  processor: "bass-fuzz",
  sliders: [
    ["fuzz", 0, 10, 0.01, 6, "fuzz"],
    ["tone", 0, 10, 0.01, 5, "tone"],
    ["level", -40, 12, 0.1, -12, "level"],
    ["clean", 0, 1.5, 0.01, 0.8, "clean low"],
    ["xover", 60, 400, 1, 150, "crossover"],
    ["gate", -90, -30, 1, -70, "gate"],
  ],
});

// OC-2/POG-style octave down (analogue divider, zero latency, monophonic).
const octave = createWorkletPedal({
  id: "octave-down-module",
  title: "octave",
  colour: "#1f618d",
  processor: "octave-down",
  sliders: [
    ["dry", 0, 1.5, 0.01, 1, "dry"],
    ["oct1", 0, 1.5, 0.01, 0.8, "oct -1"],
    ["oct2", 0, 1.5, 0.01, 0, "oct -2"],
    ["tone", 150, 2000, 1, 500, "tone"],
  ],
});

export const ocdDriveFX = ocd.fx;
export const ocdDriveSwitch = ocd.switchButton;
export const bassFuzzFX = bassFuzz.fx;
export const bassFuzzSwitch = bassFuzz.switchButton;
export const octaveDownFX = octave.fx;
export const octaveDownSwitch = octave.switchButton;
