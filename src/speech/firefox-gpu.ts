/**
 * Up to version 163, Firefox only looks every 100 ms whether the GPU is done. Cohere's decoder waits for it after every
 * word, so it took six times as long there as on the CPU. But Firefox also looks when the GPU gets something new to do,
 * even if that is nothing at all. This idea is from comment 60 on https://bugzilla.mozilla.org/show_bug.cgi?id=1870699,
 * where the cause has been fixed. This file can go when nobody uses those versions any more.
 */
export function keepFirefoxLooking(): void {
  const { createBuffer } = GPUDevice.prototype;
  const { mapAsync } = GPUBuffer.prototype;
  const queues = new WeakMap<GPUBuffer, GPUQueue>();

  GPUDevice.prototype.createBuffer = function (options) {
    const buffer = createBuffer.call(this, options);
    queues.set(buffer, this.queue);
    return buffer;
  };

  // The only way to read a result of the GPU.
  GPUBuffer.prototype.mapAsync = function (...where) {
    const done = mapAsync.apply(this, where);
    let pause = 0.5;
    let timer = setTimeout(function look(queue?: GPUQueue) {
      queue?.submit([]);
      pause = Math.min(8, pause * 2);
      timer = setTimeout(look, pause, queue);
    }, pause, queues.get(this));
    const stop = () => clearTimeout(timer);
    done.then(stop, stop);
    return done;
  };
}
