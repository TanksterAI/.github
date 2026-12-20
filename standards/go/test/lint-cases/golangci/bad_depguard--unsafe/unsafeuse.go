package unsafeuse

import "unsafe"

// Size uses unsafe.
func Size() uintptr {
	return unsafe.Sizeof(int64(0))
}
