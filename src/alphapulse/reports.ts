import { type StrategyRegistry } from './registry';
import { rankStrategies } from './ranking';
import { type AlphaRegime, type Report, type StrategyMeta, type StrategyStatus } from './types';

export interface ReportInputs {
  period: 'daily' | 'weekly' | 'monthly';
  regime: AlphaRegime | null;
  activated: string[];
  disabled: string[];
  evolved: string[];
  lessonsLearned: string[];
  /** Composite score of the best strategy in the previous period, for delta. */
  prevBestScore: number | null;
}

/** Builds a human-readable performance report summarizing what the AI learned. */
export class ReportGenerator {
  constructor(private readonly registry: StrategyRegistry) {}

  generate(inputs: ReportInputs): Report {
    const ranked = rankStrategies(
      this.registry
        .list()
        .filter((m) => m.metrics)
        .map((m) => ({
          name: m.name,
          version: m.version,
          score: m.metrics!.compositeScore,
          metrics: m.metrics!,
        })),
    );

    const top = ranked.slice(0, 5).map((r) => ({
      name: r.name,
      version: r.version,
      compositeScore: r.score,
      status: this.statusOf(r.name, r.version),
    }));
    const worst = ranked
      .slice(-3)
      .reverse()
      .map((r) => ({
        name: r.name,
        version: r.version,
        compositeScore: r.score,
        status: this.statusOf(r.name, r.version),
      }));

    const bestNow = ranked[0]?.score ?? null;
    let delta = 'n/a';
    if (bestNow !== null && inputs.prevBestScore !== null) {
      const d = bestNow - inputs.prevBestScore;
      delta = `${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)}% vs previous period`;
    }

    const summary =
      `Regime: ${inputs.regime ?? 'unknown'}. ` +
      `Active strategies: ${this.registry.listActive().length}. ` +
      `Best performer: ${top[0]?.name ?? 'none'} (score ${top[0]?.compositeScore ?? 0}). ` +
      `Performance ${delta}.`;

    return {
      period: inputs.period,
      generatedAt: Date.now(),
      regime: inputs.regime,
      summary,
      topStrategies: top,
      worstStrategies: worst,
      activated: inputs.activated,
      disabled: inputs.disabled,
      evolved: inputs.evolved,
      lessonsLearned: inputs.lessonsLearned,
      performanceDelta: delta,
    };
  }

  private statusOf(name: string, version: number): StrategyStatus {
    return this.registry.getMeta(name, version)?.status ?? 'candidate';
  }
}

export function metaKey(m: StrategyMeta): string {
  return `${m.name}@v${m.version}`;
}
