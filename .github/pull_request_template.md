## Summary

-

## Validation

- [ ] `node --test tests/*.test.js`
- [ ] `bash -n rootfs/usr/local/bin/agentos build/build.sh build/pack-tui.sh tests/wsl.sh` (if scripts changed)
- [ ] Real WSL 2 verification `tests/wsl.sh` (if `build/` or `rootfs/` changed)
