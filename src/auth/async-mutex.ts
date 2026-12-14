export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => current);

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async waitForIdle(): Promise<void> {
    let snapshot = this.tail;
    await snapshot;
    while (this.tail !== snapshot) {
      snapshot = this.tail;
      await snapshot;
    }
  }
}
