import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Cart() {
  const [quantity, setQuantity] = useState(null);
  async function update(method) {
    const headers = method === 'POST' ? { 'X-CSRFToken': document.cookie.split('csrftoken=')[1] } : {};
    const response = await fetch('/api/cart/', { method, headers });
    if (!response.ok) throw new Error('Cart unavailable');
    setQuantity((await response.json()).quantity);
  }
  useEffect(() => { update('GET'); }, []);
  return <><h1>Cart</h1><output data-testid="count">{quantity}</output>
    <button data-testid="add" disabled={quantity === null} onClick={() => update('POST')}>Add to cart</button></>;
}
createRoot(document.getElementById('app')).render(<Cart />);
