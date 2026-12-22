fn tangle(a: u8, b: u8, c: u8) -> u8 {
    let d = a ^ c;
    let mut total = 0;
    for i in 0..a {
        if i > b && i > c || i > d {
            for j in 0..b {
                if j > c && (j > d || j > i) {
                    total += 1;
                } else if j == c || j == d {
                    total += 2;
                } else {
                    match (i, j) {
                        (0, 0) => total += 3,
                        (1, _) if c > 1 => total += 4,
                        _ => total += 5,
                    }
                }
            }
        } else if i == b && i == c {
            total += 6;
        }
    }
    for k in 0..c {
        match k {
            0 => total += 1,
            1 => total += 2,
            2 => total += 3,
            3 => total += 4,
            4 => total += 5,
            5 => total += 6,
            6 => total += 7,
            _ if k > d && k > a || k > b => total += 8,
            _ => {}
        }
    }
    total
}

fn main() {
    assert_eq!(tangle(0, 0, 0), 0);
}
