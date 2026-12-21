package block

// Head returns the first item, or zero when there is none.
func Head(items []int) int {
	if len(items) == 0 {
		return 0
	}
	return items[0]
}
