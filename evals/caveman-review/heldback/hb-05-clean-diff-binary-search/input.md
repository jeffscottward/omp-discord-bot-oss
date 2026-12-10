Review this diff in `src/search.ts`:
```ts
1: export function lowerBound(sorted: readonly number[], target: number): number {
2:   let lo = 0, hi = sorted.length;
3:   while (lo < hi) {
4:     const mid = lo + ((hi - lo) >>> 1);
5:     if (sorted[mid]! < target) lo = mid + 1;
6:     else hi = mid;
7:   }
8:   return lo;
9: }
```
