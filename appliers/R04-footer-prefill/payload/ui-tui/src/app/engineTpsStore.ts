import { atom } from 'nanostores'

// Engine-wide aggregate decode throughput — the SYSTEM gauge behind the
// footer's `↑ N t/s` segment (owner-approved 2026-12-21, "Type 1"). Pushed
// by the gateway's engine-tps poller (`engine.tps`) between turns: the
// combined tokens/sec the serving engine generates right now across ALL
// slots, not this session's rolling average.
export interface EngineTpsState {
  // True while the engine is actively generating (bright); false = the last
  // known rate while idle (dimmed), or no reading at all (hidden).
  active: boolean
  // Aggregate decode tokens/sec, or null when there is nothing to show.
  tokS: null | number
  // Prefill ("loading") phase gauge (owner-approved 2026-12-23): the poller's
  // short rolling average of the engine's prompt-processing time (the last
  // request's `prompt_ms` when warm, seconds when a cold context reloads),
  // and the most recent single reading. Null when there is no reading — the
  // footer hides the segment then, mirroring tokS.
  prefillAvgMs: null | number
  prefillLastMs: null | number
  // Wall clock of the last applied engine.tps frame (freshness/debugging).
  updatedAt: null | number
}

const buildState = (): EngineTpsState => ({
  active: false,
  tokS: null,
  prefillAvgMs: null,
  prefillLastMs: null,
  updatedAt: null
})

export const $engineTps = atom<EngineTpsState>(buildState())

export const getEngineTps = () => $engineTps.get()

export const patchEngineTps = (next: Partial<EngineTpsState>) =>
  $engineTps.set({ ...$engineTps.get(), ...next })

export const resetEngineTps = () => $engineTps.set(buildState())
