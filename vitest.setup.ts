// Many tests here run long stretches of synchronous work. Between tests the worker has to get a turn at its timers, or the test
// runner's own messages to it time out, however well the tests are doing.
import { afterEach } from 'vitest';

afterEach(() => new Promise<void>((done) => setImmediate(done)));
