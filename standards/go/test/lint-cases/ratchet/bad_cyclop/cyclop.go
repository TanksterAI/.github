package cyclop

// Tally has many branches.
func Tally(a int) int {
	total := 0
	switch a {
	case 3:
		total += 3
	case 4:
		total += 4
	case 5:
		total += 5
	case 6:
		total += 6
	case 7:
		total += 7
	case 8:
		total += 8
	case 9:
		total += 9
	case 10:
		total += 10
	case 11:
		total += 11
	case 12:
		total += 12
	case 13:
		total += 13
	case 14:
		total += 14
	case 99:
		total++
	}
	return total
}
