import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Cart() {
  const [quantity, setQuantity] = useState(null);
  async function update(method) {
    if (method === 'POST' && document.getElementById('app').dataset.mode === 'local') {
      setQuantity(quantity + 1);
      return;
    }
    const headers = method === 'POST' ? { 'X-CSRFToken': document.cookie.split('csrftoken=')[1] } : {};
    const response = await fetch('/api/cart/', { method, headers });
    if (!response.ok) throw new Error('Cart unavailable');
    setQuantity((await response.json()).quantity);
  }
  useEffect(() => { update('GET'); }, []);
  return <><h1>Cart</h1><output data-testid="count">{quantity}</output>
    <button data-testid="add" disabled={quantity === null} onClick={() => update('POST')}>Add to cart</button></>;
}
function Booking() {
  const [state, setState] = useState('');
  useEffect(() => {
    fetch('/api/book/').then(response => response.json()).then(result => setState(result.state));
  }, []);
  return <main><h1>Booking</h1><output data-testid="status">{state}</output></main>;
}

createRoot(document.getElementById('app')).render(location.pathname === '/booking/' ? <Booking /> : <Cart />);
