// Generic pedal backed by an AudioWorklet processor (see assets/worklets/).
// Exposes the same shape as the other FX modules: .input / .output Tone nodes,
// setParameter(), connect(), disconnect().
//
// The worklet module is loaded once and shared by every pedal. Until it has
// loaded (a few ms after page load) the pedal is silent rather than bypassed,
// so you never hear an unprocessed burst when it switches over.

const WORKLET_URL = new URL("../../worklets/bassFX.worklet.js", import.meta.url).href;
let workletLoad = null;

function loadWorklet() {
  if (!workletLoad) {
    // Not Tone's addAudioWorkletModule(): Tone 14.8 caches a single module per
    // context, and its own BitCrusher worklet already claims that slot.
    workletLoad = Tone.getContext()
      .rawContext.audioWorklet.addModule(WORKLET_URL)
      .catch((err) => {
        console.error("Could not load bass FX worklet:", err);
        workletLoad = null;
        throw err;
      });
  }
  return workletLoad;
}

class WorkletFXModule {
  constructor(id, title, colour, processorName, initialParams = {}) {
    this.id = id;
    this.title = title;
    this.processorName = processorName;
    this.params = { ...initialParams };
    this.node = null;

    this.input = new Tone.Gain(1);
    this.output = new Tone.Gain(1);

    this.ready = loadWorklet().then(() => {
      const ctx = Tone.getContext();
      this.node = ctx.createAudioWorkletNode(processorName, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        channelInterpretation: "speakers",
      });
      for (const [name, value] of Object.entries(this.params)) this.applyParam(name, value);
      this.input.connect(this.node);
      Tone.connect(this.node, this.output);
    });

    const moduleElement = document.getElementById(id);
    if (moduleElement) {
      moduleElement.style.backgroundColor = colour;
      const titleElement = document.createElement("h2");
      titleElement.textContent = title;
      moduleElement.appendChild(titleElement);
    }
  }

  applyParam(name, value) {
    const param = this.node && this.node.parameters.get(name);
    if (param) param.setValueAtTime(value, Tone.getContext().currentTime);
    else if (this.node) console.error(`${this.processorName}: unknown parameter "${name}"`);
  }

  setParameter(name, value) {
    this.params[name] = value;
    this.applyParam(name, value);
  }

  connect(destination) {
    this.output.connect(destination.input || destination);
  }

  disconnect() {
    this.output.disconnect();
  }
}

export default WorkletFXModule;
