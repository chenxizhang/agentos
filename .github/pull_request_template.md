## Summary

-

## Validation

- [ ] `node --test tests/*.test.js`
- [ ] `for s in rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh; do bash -n "$s"; done` (if scripts changed)
- [ ] Real WSL verification `tests/wsl.sh` (if `build/` or `rootfs/` changed)
