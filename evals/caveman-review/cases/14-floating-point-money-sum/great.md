`L32,L35: 🔴 bug: binary float addition (`0.1 + 0.2 !== 0.3`) makes exact `paid === due` fail on valid payments. Compute and compare integer cents (`Math.round(d * 100)`).`
