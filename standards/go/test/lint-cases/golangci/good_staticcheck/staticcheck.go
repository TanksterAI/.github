package staticcheck

// Negative reports whether a signed value is below zero.
func Negative(i int) bool {
	return i < 0
}
