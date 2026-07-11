import { type FeedMessage, type FeedCategory } from './types';

type Listener = (msg: FeedMessage) => void;

export class ReasoningFeed {
  private static instance: ReasoningFeed;
  private messages: FeedMessage[] = [];
  private nextId = 1;
  private readonly maxMessages = 200;
  private listeners: Set<Listener> = new Set();

  static getInstance(): ReasoningFeed {
    if (!ReasoningFeed.instance) {
      ReasoningFeed.instance = new ReasoningFeed();
    }
    return ReasoningFeed.instance;
  }

  push(category: FeedCategory, text: string, symbol?: string): FeedMessage {
    const msg: FeedMessage = {
      id: this.nextId++,
      timestamp: Date.now(),
      category,
      text,
      symbol,
    };
    this.messages.push(msg);
    if (this.messages.length > this.maxMessages) {
      this.messages.splice(0, this.messages.length - this.maxMessages);
    }
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch {
        /* ignore */
      }
    }
    return msg;
  }

  getMessages(): FeedMessage[] {
    return [...this.messages];
  }

  getRecent(count: number): FeedMessage[] {
    return this.messages.slice(-count);
  }

  onMessage(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.messages = [];
    this.nextId = 1;
  }
}
