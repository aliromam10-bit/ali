import { type FeedMessage, type FeedCategory } from './types';

type Listener = (msg: FeedMessage) => void;

export class ReasoningFeed {
  private static instance: ReasoningFeed;
  private messages: FeedMessage[] = [];
  private nextId = 1;
  private readonly maxMessages = 200;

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
    return msg;
  }

  getMessages(): FeedMessage[] {
    return [...this.messages];
  }
}
