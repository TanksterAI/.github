fn deep(a: u8) -> u8 {
    let mut total = 0;
    if a > 0 {
        for i in 0..a {
            if i > 1 {
                while total < 3 {
                    total += 1;
                }
            }
        }
    }
    total
}

fn main() {
    assert_eq!(deep(0), 0);
}
