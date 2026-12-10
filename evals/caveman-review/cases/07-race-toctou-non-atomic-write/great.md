`L51-55: 🔴 bug: non-atomic read-modify-write on `itemsPath` loses concurrent updates and corrupts JSON on crash. Take file lock (`flock`) and write via temp file + `renameSync`.`
