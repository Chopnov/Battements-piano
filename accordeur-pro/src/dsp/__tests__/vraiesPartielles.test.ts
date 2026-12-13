import { describe, expect, it } from 'vitest';
import { AudioProcessor } from '../audioProcessor';
import { NoteTracker } from '../noteTracker';
import { SR, synthNote, whiteNoise, add } from './synth';
import { constraintsFor, combine, summarizePartials, octavePairs, cleanOctave, type Tuned, type TunedNote } from '../../tuning/reference';
import type { PartialMatch } from '../types';
import type { OctaveType } from '../../tuning/stretch';

interface Spec { f0: number; B: number; detune?: Record<number, number>; k1Gain?: number }
const sig = (midi: number, s: Spec) => add(whiteNoise(2.2, 3e-4, 9), synthNote({ ...s, dur: 1.8, kMin: midi < 33 ? 2 : 1 }, 4), 0);

/** Joue la note et la mémorise comme l'appli : f0 et partielles des 0,5 dernières s de fenêtres valides. */
function memorize(midi: number, s: Spec): TunedNote {
  const proc = new AudioProcessor({ sampleRate: SR }), t = new NoteTracker(); proc.setTracker(t); t.setCurrent(midi);
  const fr: [number, number, PartialMatch[], number][] = [];
  proc.push(whiteNoise(0.8, 3e-4, 5));
  const x = sig(midi, s);
  for (let i = 0; i < x.length; i += 2048) for (const e of proc.push(x.subarray(i, i + 2048))) if (e.frame) fr.push([e.time, e.frame.fit.f0, e.frame.fit.partials, e.fused?.B ?? e.frame.fit.B]);
  const end = fr[fr.length - 1][0], last = fr.filter(f => end - f[0] <= 0.5);
  const f0 = Math.exp(last.reduce((a, f) => a + Math.log(f[1]), 0) / last.length);
  return { f0, B: last[last.length - 1][3], p: summarizePartials(last.map(f => f[2])) };
}

/** Écart médian (cents) lu par l'appli sur la note jouée. */
function read(midi: number, s: Spec, tuned: Tuned, oct: OctaveType): number {
  const proc = new AudioProcessor({ sampleRate: SR }), t = new NoteTracker(); proc.setTracker(t); t.setCurrent(midi);
  const vals: number[] = [];
  proc.push(whiteNoise(0.8, 3e-4, 5));
  const x = sig(midi, s);
  for (let i = 0; i < x.length; i += 2048) for (const e of proc.push(x.subarray(i, i + 2048))) {
    if (!e.frame) continue;
    const c = combine(constraintsFor(e.frame.note.midi, tuned, oct, e.frame.fit.f0, e.fused?.B ?? e.frame.fit.B, e.frame.fit.partials));
    if (c) vals.push(c.cents);
  }
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}

const kf = (s: Spec, k: number) => k * s.f0 * Math.sqrt(1 + s.B * k * k) * 2 ** ((s.detune?.[k] ?? 0) / 1200);

describe('octaves sur les vraies partielles de la note accordée', () => {
  // Fa2 dont la 3e partielle sonne 2,5 ct plus haut que le modèle (corde filée) : défaut typique qui fait battre l'octave strobe figé
  const F2: Spec = { f0: 87.4, B: 3e-4, detune: { 3: 2.5 } };
  const midiF2 = 41, midiF1 = 29, BF1 = 4e-4;

  it('les partielles mémorisées sont les vraies (écart à 0,3 ct près)', () => {
    const n = memorize(midiF2, F2);
    expect(n.p![3]).toBeDefined();
    expect(Math.abs(1200 * Math.log2(n.p![3][0] / kf(F2, 3)))).toBeLessThan(0.3);
  });

  it('Fa1 en 6:3 sur ce Fa2 : lu juste quand sa 6e partielle tombe sur la vraie 3e de Fa2, le modèle seul se tromperait', () => {
    const ref = memorize(midiF2, F2);
    const f = kf(F2, 3) / (6 * Math.sqrt(1 + BF1 * 36));        // Fa1 dont l'octave 6:3 ne bat pas
    const withP = read(midiF1, { f0: f, B: BF1, k1Gain: 0.05 }, { [midiF2]: ref }, '6:3');
    const modelOnly = read(midiF1, { f0: f, B: BF1, k1Gain: 0.05 }, { [midiF2]: { f0: ref.f0, B: ref.B } }, '6:3');
    expect(Math.abs(withP)).toBeLessThan(0.3);
    expect(Math.abs(modelOnly)).toBeGreaterThan(1.2);
  });

  it('Fa3 sur Fa2 en temps réel : la lecture suit le désaccord de la note jouée', () => {
    const ref = memorize(midiF2, F2), BF3 = 6e-4;
    const pure = kf(F2, 4) / (2 * Math.sqrt(1 + BF3 * 4));       // 4:2
    const tuned = { [midiF2]: ref };
    expect(Math.abs(read(53, { f0: pure, B: BF3 }, tuned, '4:2'))).toBeLessThan(0.3);
    expect(read(53, { f0: pure * 2 ** (3 / 1200), B: BF3 }, tuned, '4:2')).toBeCloseTo(3, 0);
  });

  it('octave propre : entre les paires, au plus près de celle qui pèse le plus', () => {
    const ref = memorize(midiF2, F2), BF3 = 6e-4;
    const f = kf(F2, 4) / (2 * Math.sqrt(1 + BF3 * 4));
    const c = read(53, { f0: f, B: BF3 }, { [midiF2]: ref }, 'propre');
    // la cible propre se situe entre la paire la plus serrée et la plus large (ici 4:2 pure : 2:1 lu haut, 6:3 et 8:4 lus bas)
    const pairs = octavePairs(53, 41, ref, f, BF3).filter(p => ref.p![2 * p.j]);
    const cs = pairs.map(p => p.cents);
    expect(c).toBeGreaterThan(Math.min(...cs) - 0.3);
    expect(c).toBeLessThan(Math.max(...cs) + 0.3);
    expect(Math.abs(c)).toBeLessThan(2.5);
  });

  it('cleanOctave : moyenne pondérée, paire principale = poids max', () => {
    const pairs = [
      { j: 1, name: '2:1', cents: -1, beatHz: 0, measured: true, w: 1 },
      { j: 2, name: '4:2', cents: 1, beatHz: 0, measured: true, w: 3 },
      { j: 3, name: '6:3', cents: 5, beatHz: 0, measured: false, w: 0 },
    ];
    const r = cleanOctave(pairs)!;
    expect(r.cents).toBeCloseTo(0.5, 6);
    expect(r.main.name).toBe('4:2');
    expect(octavePairs(53, 41, { f0: 87.4, B: 0 }, 174.8, 0).every(p => Math.abs(p.cents) < 1e-9)).toBe(true);
  });
});

import { fallbackCents } from '../../tuning/reference';
describe('repli sans courbe générique', () => {
  it('rien d’accordé : diapason ; sinon tempérament égal depuis la note accordée la plus proche', () => {
    const B = 1e-3, f1 = 440, f0 = f1 / Math.sqrt(1 + B);
    expect(Math.abs(fallbackCents(69, {}, f0, B, 440).cents)).toBeLessThan(1e-9);
    expect(fallbackCents(69, {}, f0, B, 442).label).toMatch(/diapason 442/);
    // Do4 avec seulement La4 accordé à +1 ct : visé à 9 demi-tons égaux sous ce La4 réel
    const A4 = { f0: 440 * 2 ** (1 / 1200), B: 0 }, c4 = A4.f0 * 2 ** (-9 / 12);
    const r = fallbackCents(60, { 69: A4 }, c4 / Math.sqrt(1 + B), B, 440);
    expect(Math.abs(r.cents)).toBeLessThan(1e-9);
    expect(r.label).toBe('approche depuis La4');
  });
});
