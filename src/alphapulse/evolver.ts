import { type IStrategy, type TradeSignal, type WeightedVote } from '../strategy/types';
import { type SanitizedData } from '../data/types';

export interface CompositeMember {
  strategy: IStrategy;
  weight: number;
}

/**
 * A strategy variant produced by combining the strongest parts (signals) of
 * existing strategies. Each member votes; votes are weighted and only a
 * consensus above threshold produces a signal. This is the core "combine the
 * best of existing strategies" mechanism.
 */
export class CompositeCandidateStrategy implements IStrategy {
  readonly name: string;
  readonly version: number;
  readonly members: CompositeMember[];
  private readonly threshold: number;
  readonly lineage: string[];

  constructor(name: string, version: number, members: CompositeMember[], threshold = 0.6) {
    this.name = name;
    this.version = version;
    this.members = members;
    this.threshold = threshold;
    this.lineage = members.map((m) => m.strategy.name);
  }

  async evaluate(symbol: string, data: SanitizedData): Promise<TradeSignal | null> {
    let buy = 0;
    let sell = 0;
    let total = 0;
    const votes: WeightedVote[] = [];

    for (const m of this.members) {
      const sig = await Promise.resolve(m.strategy.evaluate(symbol, data));
      if (!sig || sig.type === 'HOLD') continue;
      const w = m.weight * sig.confidence;
      if (sig.type === 'BUY') buy += w;
      else sell += w;
      total += w;
      votes.push({ strategy: m.strategy.name, weight: w, signal: sig, score: w });
    }

    if (total === 0) return null;
    const nb = buy / total;
    const ns = sell / total;

    if (nb >= this.threshold) {
      return this.build('BUY', nb, votes);
    }
    if (ns >= this.threshold) {
      return this.build('SELL', ns, votes);
    }
    return null;
  }

  private build(type: 'BUY' | 'SELL', confidence: number, votes: WeightedVote[]): TradeSignal {
    return {
      type,
      symbol: '',
      timestamp: Date.now(),
      strategy: this.name,
      confidence: +confidence.toFixed(4),
      id: `${this.name}:${type}:${Date.now()}`,
      metadata: {
        contributing: votes.filter((v) => v.signal?.type === type).map((v) => v.strategy),
        weights: votes.map((v) => ({ strategy: v.strategy, weight: +v.weight.toFixed(4) })),
      },
    };
  }
}

export interface EvolveOptions {
  /** Re-weight members to favor recent winners. */
  biasToWinners?: boolean;
  /** Consensus threshold for the new composite. */
  threshold?: number;
}

/**
 * Generates new strategy variations. `createComposite` blends the top members;
 * `mutateComposite` derives a variation by re-weighting members (e.g. favoring
 * recent winners) — a simple but real evolutionary step.
 */
export class StrategyEvolver {
  createComposite(
    name: string,
    version: number,
    members: CompositeMember[],
    opts: EvolveOptions = {},
  ): CompositeCandidateStrategy {
    return new CompositeCandidateStrategy(name, version, members, opts.threshold ?? 0.6);
  }

  mutateComposite(
    base: CompositeCandidateStrategy,
    name: string,
    version: number,
    performance: Map<string, number>,
    opts: EvolveOptions = {},
  ): CompositeCandidateStrategy {
    const members = base.members.map((m) => {
      let w = m.weight;
      if (opts.biasToWinners) {
        const score = performance.get(m.strategy.name) ?? 0.5;
        w = +(w * (0.5 + score)).toFixed(3);
      }
      return { strategy: m.strategy, weight: w };
    });
    return new CompositeCandidateStrategy(name, version, members, opts.threshold ?? 0.6);
  }
}
