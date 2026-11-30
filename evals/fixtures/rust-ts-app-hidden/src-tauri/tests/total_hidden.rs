use pedidos::total_cents;

#[test]
fn percent_discount_applies_to_the_subtotal() {
    assert_eq!(total_cents(&[(1000, 2)], 10), 1800);
    assert_eq!(total_cents(&[(999, 3)], 0), 2997);
    assert_eq!(total_cents(&[(1000, 1)], 100), 0);
}
