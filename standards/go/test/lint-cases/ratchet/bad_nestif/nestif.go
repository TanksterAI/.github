package nestif

// Deep nests conditions.
func Deep(a, b, c int) int {
	if a > 0 {
		if b > 0 {
			if c > 0 {
				return a + b + c
			}
		}
	}
	return 0
}
