// The total of an order at the café counter, in a currency (host/01). An item the counter
// does not sell is named, so that the flow can refuse the order.
const PRICES = { latte: 4.5, cappuccino: 4, tea: 2.5, croissant: 3, cookie: 2 };
const RATES = { USD: 1, EUR: 0.9 };

export default ({ items = [], currency = 'USD' }) => {
  const unknown = items.find((item) => !Object.hasOwn(PRICES, item));
  if (unknown) return { unknown };
  const rate = Object.hasOwn(RATES, currency) ? RATES[currency] : 1;
  const total = items.reduce((sum, item) => sum + PRICES[item], 0) * rate;
  return { currency, total: Math.round(total * 100) / 100 };
};
