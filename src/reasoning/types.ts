export type FeedCategory =
  'DATA' | 'STRATEGY' | 'RISK' | 'MANIPULATION' | 'EXECUTION' | 'SYSTEM' | 'BRAIN' | 'ALPHAPULSE';

export interface FeedMessage {
  id: number;
  timestamp: number;
  category: FeedCategory;
  text: string;
  symbol?: string;
}
