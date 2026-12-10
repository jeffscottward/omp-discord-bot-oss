Review this diff in `src/billing.ts`:
```ts
31: export function invoiceTotal(dollars: number[]): number {
32:   return dollars.reduce((a, b) => a + b, 0);
33: }
34: export function isPaid(paid: number, due: number): boolean {
35:   return paid === due;
36: }
```
