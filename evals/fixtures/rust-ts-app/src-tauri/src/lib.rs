/// Order total in cents: (unit price in cents, quantity) items, then a
/// discount in percent.
pub fn total_cents(items: &[(u32, u32)], discount_pct: u32) -> u32 {
    let subtotal: u32 = items.iter().map(|(price, qty)| price * qty).sum();
    subtotal - discount_pct
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_discount_sums_the_items() {
        assert_eq!(total_cents(&[(1000, 2), (250, 1)], 0), 2250);
    }
}
