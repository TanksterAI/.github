package staticcheck

// Negative can never be true for an unsigned value.
func Negative(u uint) bool {
	return u < 0
}
