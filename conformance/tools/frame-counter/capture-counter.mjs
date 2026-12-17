import fs from 'node:fs';
import path from 'node:path';

// Record Chrome compositor updates, or explicitly sample browsers without
// a CDP screencast. Keep every notification, including duplicates.
export async function createCapture(page, shots, errors, sampling) {
  const client = sampling ? undefined : await page.context().newCDPSession(page);
  const times = [];
  const pending = new Set();
  let stopped = false;
  function track(task) {
    const job = task.catch(error => errors.push(error.message));
    pending.add(job);
    void job.then(() => pending.delete(job));
  }
  function save(data) {
    // Synchronous disk writes delay the acknowledgement on busy systems.
    const file = path.join(shots, 's' + String(times.length).padStart(5, '0') + '.png');
    times.push(performance.now() / 1000);
    track(fs.promises.writeFile(file, data));
  }
  client?.on('Page.screencastFrame', ({ data, sessionId }) => {
    // Chrome can deliver a final PNG after stopScreencast completes.
    // Save it, but the stopped session accepts no further ACKs.
    if (!stopped) track(client.send('Page.screencastFrameAck', { sessionId }));
    save(Buffer.from(data, 'base64'));
  });

  return {
    sample: async () => save(await page.screenshot({ type: 'png' })),
    start: () => client?.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }),
    async stop() {
      if (client && !stopped) {
        await client.send('Page.stopScreencast');
        stopped = true;
      }
    },
    async finish() {
      try {
        await client?.send('Runtime.evaluate', { expression: '0' });
        await Promise.all(pending);
      } finally {
        try {
          await client?.detach();
        } finally {
          // A frame received while detaching still needs its write to finish.
          await Promise.all(pending);
        }
      }
      return { captured: times.length, receiptSeconds: times.map(t => t - times[0]) };
    },
  };
}
