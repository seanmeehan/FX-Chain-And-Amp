import SliderParameters from "../audioModulesAndComponents/sliderParameters.js";
import ButtonSwitch from "../audioModulesAndComponents/buttonSwitch.js";
import WorkletFXModule from "../fxModuleObjectConstructors/workletFXModule.js";

// Builds a worklet-backed pedal: sliders, module, and on/off switch.
// Each slider spec: [workletParam, min, max, step, default, label]
// Slider order is what presets store, so only ever append new sliders.
export default function createWorkletPedal({ id, title, colour, processor, sliders }) {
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
