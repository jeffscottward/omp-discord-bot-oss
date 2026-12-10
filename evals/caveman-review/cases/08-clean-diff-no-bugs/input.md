Review this diff in `src/math.ts`:
```ts
1: export function clamp(value: number, min: number, max: number): number {
2:   if (min > max) throw new RangeError('min must be <= max');
3:   if (Number.isNaN(value)) return min;
4:   return Math.min(max, Math.max(min, value));
5: }
```
