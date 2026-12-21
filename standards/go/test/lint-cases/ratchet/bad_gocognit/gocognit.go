package gocognit

// Tangle nests loops and conditions.
func Tangle(a, b, c int) int {
	total := 0
	for i := 0; i < a; i++ {
		if i > b && i > c || i == 3 {
			for j := 0; j < b; j++ {
				if j > c && (j > i || j == 4) {
					total++
				} else if j == c || j == 5 {
					total += 2
				} else {
					for k := 0; k < c; k++ {
						if k > j {
							total += 3
						}
					}
				}
			}
		} else if i == b && i == c {
			total += 6
		}
	}
	return total
}
