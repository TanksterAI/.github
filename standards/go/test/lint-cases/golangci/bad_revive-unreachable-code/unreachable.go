package unreachable

// Value has code after the return.
func Value() int {
	return 1
	return 2
}
