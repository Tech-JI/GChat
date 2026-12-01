import { ExpirationQueue } from '../../src/expiration.ts';

const queue = new ExpirationQueue(process.env.AUTH_DB!);
const adapter = queue.oidcAdapter('AuthorizationCode');
process.on('message', async (message: { action: string; id: string; publicKey?: string }) => {
  try {
    if (message.action === 'read') {
      const code = await adapter.find(message.id);
      process.send!({ result: code && !code.consumed ? 'unconsumed' : 'missing' });
    } else if (message.action === 'consume') {
      await adapter.consume(message.id);
      process.send!({ result: 'consumed' });
    } else if (message.action === 'register') {
      queue.createPersona({ id: message.id, publicKey: message.publicKey!, expiresAt: 12345 }, 'http://127.0.0.1:8080');
      process.send!({ result: 'registered' });
    }
  } catch { process.send!({ result: 'rejected' }); }
});
process.send!({ result: 'ready' });
