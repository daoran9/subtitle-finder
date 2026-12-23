import { readFile } from "node:fs/promises";

// Silero 的 16 kHz 输入每帧 512 个样本，前置 64 个样本作为上下文。
// 每个窗口单独初始化循环状态，避免跨时间段串音。
export async function createSpeechDetector() {
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const model = await readFile(new URL("../vendor/silero_vad.onnx", import.meta.url));
  const session = await InferenceSession.create(model, { intraOpNumThreads: 1, executionProviders: ["cpu"] });
  const sr = new Tensor("int64", BigInt64Array.of(16000n), []);
  return {
    close: () => session.release(),
    async detect(pcm, signal) {
      let state = new Tensor("float32", new Float32Array(256), [2, 1, 128]);
      const samples = new Float32Array(576);
      const input = new Tensor("float32", samples, [1, 576]);
      const speech = new Float32Array(Math.floor(pcm.length / 1024));
      for (let i = 0; i < speech.length; i++) {
        signal.throwIfAborted();
        samples.copyWithin(0, 512);
        for (let j = 0; j < 512; j++) samples[64 + j] = pcm.readInt16LE(i * 1024 + j * 2) / 32768;
        const { output, stateN } = await session.run({ input, state, sr });
        speech[i] = output.data[0];
        state = stateN;
      }
      return speech;
    },
  };
}

// 用相同音频比较调整前后的字幕覆盖与语音概率。重叠字幕只计一次。
function subtitleMask(length, cues, delta) {
  const mask = new Uint8Array(length);
  const frame = t => Math.max(0, Math.ceil((t + delta) / 0.032 - 0.5));
  for (const cue of cues) mask.fill(1, frame(cue.start), frame(cue.end));
  return mask;
}

export function speechFit(speech, cues, delta) {
  const mask = subtitleMask(speech.length, cues, delta);
  let sum = 0, squares = 0, covered = 0, overlap = 0;
  for (let i = 0; i < speech.length; i++) {
    sum += speech[i];
    squares += speech[i] ** 2;
    covered += mask[i];
    overlap += mask[i] * speech[i];
  }
  const n = speech.length;
  const norm = Math.sqrt((n * squares - sum * sum) * covered * (n - covered));
  return norm > 0 ? (n * overlap - sum * covered) / norm : 0;
}

// 固定分母的互相关，窗口外按均值补齐，避免只靠边缘几句取得高分。
export function speechEstimate(speech, cues) {
  const mask = subtitleMask(speech.length, cues, 0);
  const n = speech.length;
  const covered = mask.reduce((a,b) => a + b, 0);
  const mean = speech.reduce((a,b) => a + b, 0) / n;
  const variance = speech.reduce((v,x) => v + (x - mean) ** 2, 0);
  const norm = Math.sqrt(variance * covered * (1 - covered / n));
  if (!(norm > 0) || mean < 0.03 || mean > 0.97) return null;
  const limit = Math.floor(Math.min(30, n * 0.032 / 3) / 0.032);
  const scores = [];
  let peak = -Infinity, lag = 0;
  for (let shift = -limit; shift <= limit; shift++) {
    let sum = 0;
    for (let i = Math.max(0, -shift); i < Math.min(n, n - shift); i++) {
      sum += (mask[i] - covered / n) * (speech[i + shift] - mean);
    }
    scores.push(sum / norm);
    if (sum / norm > peak) { peak = sum / norm; lag = shift; }
  }
  const second = Math.max(...scores.filter((_,i) => Math.abs(i - limit - lag) > 31));
  // 经验门槛，不把低相关、多个近似峰或搜索边界当成可靠偏移。
  if (Math.abs(lag) === limit || peak < 0.2 || peak - second < 0.04) return null;
  return lag * 0.032;
}
