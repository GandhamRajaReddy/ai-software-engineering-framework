import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';

function Cart() {
  const [count, setCount] = useState<number | null>(null);
  const [error, setError] = useState(false);
  async function update(method: 'GET' | 'POST') {
    try {
      const response = await fetch('/api/cart', { method });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (!Number.isSafeInteger(data.quantity)) throw Error();
      setCount(data.quantity);
    } catch { setError(true); }
  }
  useEffect(() => { void update('GET'); }, []);
  return <main><output><span>{count}</span></output>
    <button disabled={count === null} onClick={() => update('POST')}>Add to cart</button>
    {error && <p role="alert">Cart unavailable</p>}</main>;
}
createRoot(document.querySelector('main')!).render(<Cart />);
