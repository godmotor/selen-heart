// A bounded heap with the worst kept entry at its root. `order` uses sort's sign.
export function topK(k, order) {
  const heap = [];
  return {
    worst: () => heap.length === k ? heap[0] : undefined,
    add(value) {
      if (heap.length < k) {
        let i = heap.length;
        heap.push(value);
        while (i > 0) {
          const p = Math.floor((i-1)/2);
          if (order(value,heap[p]) <= 0) break;
          heap[i] = heap[p]; i = p;
        }
        heap[i] = value;
      } else if (order(value,heap[0]) < 0) {
        let i = 0;
        while (2*i+1 < heap.length) {
          let child = 2*i+1;
          if (child+1 < heap.length && order(heap[child+1],heap[child]) > 0) child++;
          if (order(heap[child],value) <= 0) break;
          heap[i] = heap[child]; i = child;
        }
        heap[i] = value;
      }
    },
    sorted: () => heap.sort(order),
  };
}
