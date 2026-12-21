package misc

// Drain consumes the items.
func Drain(items []int) int {
	total := 0
	for _, item := range items {
		total += item
	}
	return total
}
