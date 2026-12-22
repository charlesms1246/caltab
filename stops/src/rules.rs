// The trigger maths, with no accounts in it. A price is lamports x 1e12 per raw token unit.
use crate::StopOrder;

pub const SCALE: u128 = 1_000_000_000_000;
pub const BPS: u128 = 10_000;
pub const MAX_FLOOR: u16 = 5_000;
pub const GRACE: i64 = 600;

pub const ARMED: u8 = 0;
pub const FIRED: u8 = 1;
pub const SOLD: u8 = 2;
pub const CANCELLED: u8 = 3;
pub const EXPIRED: u8 = 4;
pub const REFUNDED: u8 = 5;

pub const STOP: u8 = 1;
pub const TAKE: u8 = 2;
pub const TRAIL: u8 = 3;

pub fn price(virtual_sol: u64, virtual_token: u64) -> Option<u64> {
    (virtual_sol as u128).checked_mul(SCALE)?.checked_div(virtual_token as u128)?.try_into().ok()
}

// A fired order may still be sold a little after it expires, because it can fire just before. After that the
// price it was set for means nothing, and the coins go back instead.
pub fn too_late(o: &StopOrder, now: i64) -> bool {
    now >= o.expiry.saturating_add(GRACE)
}

fn less(value: u64, bps: u16) -> Option<u64> {
    let keep = BPS.checked_sub(bps as u128)?;
    ((value as u128).checked_mul(keep)? / BPS).try_into().ok()
}

// The level a trigger is set at, which is also what the floor is measured from.
pub fn level(o: &StopOrder, reason: u8) -> Option<u64> {
    match reason {
        STOP => Some(o.stop),
        TAKE => Some(o.take),
        TRAIL => less(o.high, o.trail_bps),
        _ => None,
    }
}

// The least the sale may return, in lamports; None if it does not fit or comes to nothing.
pub fn min_out(o: &StopOrder, reason: u8, floor_bps: u16) -> Option<u64> {
    let full = (o.amount as u128).checked_mul(level(o, reason)? as u128)? / SCALE;
    less(full.try_into().ok()?, floor_bps).filter(|least| *least > 0)
}

// The trigger this price is across, or 0. A fall past both a stop and a trail is measured from the lower of
// the two, so that the floor of one cannot block a sale the other would allow.
fn crossed(o: &StopOrder, price: u64) -> Option<u8> {
    let trail = level(o, TRAIL)?;
    let stopped = o.stop > 0 && price <= o.stop;
    let trailed = o.trail_bps > 0 && price <= trail;
    Some(if stopped && (!trailed || o.stop <= trail) {
        STOP
    } else if trailed {
        TRAIL
    } else if o.take > 0 && price >= o.take {
        TAKE
    } else {
        0
    })
}

// One reading. While armed, `reason` is the trigger being confirmed; it is final once the status is FIRED.
// None means the numbers do not fit, and nothing may be stored.
pub fn step(o: &mut StopOrder, price: u64, complete: bool, now: i64, slot: u64) -> Option<()> {
    // a crank that is catching up runs back to back; those runs are one reading, not several
    if slot < o.last_slot.checked_add(o.interval as u64)? {
        return Some(());
    }
    o.last_slot = slot;
    o.ticks = o.ticks.checked_add(1)?;
    if complete || now >= o.expiry {
        (o.status, o.reason, o.hits) = (EXPIRED, 0, 0);
        return Some(());
    }
    o.high = o.high.max(price);
    let reason = crossed(o, price)?;
    // a stop and a trail both mean the price fell, so moving between them keeps the count
    let same_way = o.reason != 0 && (o.reason == TAKE) == (reason == TAKE);
    o.hits = match reason {
        0 => 0,
        _ if same_way => o.hits.checked_add(1)?,
        _ => 1,
    };
    o.reason = reason;
    if reason != 0 && o.hits >= o.confirm {
        o.min_out = min_out(o, reason, o.floor_bps)?;
        o.fired_price = price;
        o.status = FIRED;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: u64 = 4_000_000; // about PULSE's price
    fn order() -> StopOrder {
        StopOrder {
            owner: Default::default(), id: 1, mint: Default::default(), amount: 1_000_000_000_000, stop: 0, take: 0, trail_bps: 0, floor_bps: 2_000,
            confirm: 2, hits: 0, high: P, armed_price: P, fired_price: 0, min_out: 0, expiry: 1_000, interval: 10, crank: Default::default(),
            ticks: 0, status: ARMED, reason: 0, proceeds: 0, bump: 0, last_slot: 0,
        }
    }
    // Feeds prices one interval apart and says how many it took to leave ARMED, 0 if it never did.
    fn feed(o: &mut StopOrder, prices: &[u64]) -> usize {
        for (i, p) in prices.iter().enumerate() {
            let slot = o.last_slot + o.interval as u64;
            step(o, *p, false, 0, slot).unwrap();
            if o.status != ARMED {
                return i + 1;
            }
        }
        0
    }

    #[test]
    fn price_is_lamports_per_raw_unit() {
        assert_eq!(price(1_148_088_616, 280_380_317_853_082), Some(4_094_754));
        assert_eq!(price(1, 0), None);
        assert_eq!(price(u64::MAX, 1), None);
    }

    #[test]
    fn a_stop_fires_at_its_level_and_not_above() {
        let mut o = StopOrder { stop: 3_800_000, ..order() };
        assert_eq!(feed(&mut o, &[3_800_001; 5]), 0);
        assert_eq!(feed(&mut o, &[3_800_000, 3_700_000]), 2);
        assert_eq!((o.status, o.reason, o.fired_price), (FIRED, STOP, 3_700_000));
        // 1,000,000 coins x 3.8e6 / 1e12, less 20%: measured from the level, not from the price that crossed it
        assert_eq!(o.min_out, 3_040_000);
        assert_eq!(o.ticks, 7);
    }

    #[test]
    fn a_take_fires_at_its_level_and_not_below() {
        let mut o = StopOrder { take: 4_400_000, ..order() };
        assert_eq!(feed(&mut o, &[4_399_999, 4_400_000, 4_399_999, 4_400_000, 4_500_000]), 5);
        assert_eq!((o.reason, o.min_out), (TAKE, 3_520_000));
    }

    #[test]
    fn a_trail_follows_the_high_up_and_never_down() {
        let mut o = StopOrder { trail_bps: 1_000, ..order() };
        assert_eq!(feed(&mut o, &[5_000_000, 4_600_000, 4_500_001]), 0);
        assert_eq!(o.high, 5_000_000);
        assert_eq!(feed(&mut o, &[4_500_000, 4_400_000]), 2);
        assert_eq!((o.reason, o.min_out), (TRAIL, 3_600_000));
    }

    #[test]
    fn a_bracket_fires_on_either_side() {
        let both = || StopOrder { stop: 3_800_000, take: 4_400_000, ..order() };
        let (mut down, mut up) = (both(), both());
        assert_eq!((feed(&mut down, &[1, 1]), down.reason), (2, STOP));
        assert_eq!((feed(&mut up, &[u64::MAX / 2, u64::MAX / 2]), up.reason), (2, TAKE));
    }

    #[test]
    fn confirmation_starts_again_when_the_price_returns_or_changes_side() {
        let mut o = StopOrder { stop: 3_800_000, take: 4_400_000, confirm: 3, ..order() };
        assert_eq!(feed(&mut o, &[1, 1, P, 1, 1, 9_000_000, 9_000_000, 1, 1]), 0);
        assert_eq!((o.hits, o.reason), (2, STOP));
        assert_eq!(feed(&mut o, &[P]), 0);
        assert_eq!((o.hits, o.reason), (0, 0));
        let mut once = StopOrder { stop: 3_800_000, confirm: 1, ..order() };
        assert_eq!(feed(&mut once, &[1]), 1);
    }

    #[test]
    fn runs_closer_together_than_the_interval_count_once() {
        let mut o = StopOrder { stop: 3_800_000, ..order() };
        for slot in [10, 11, 19] {
            step(&mut o, 1, false, 0, slot).unwrap();
        }
        assert_eq!((o.status, o.hits, o.ticks), (ARMED, 1, 1));
        step(&mut o, 1, false, 0, 20).unwrap();
        assert_eq!(o.status, FIRED);
    }

    #[test]
    fn a_fall_past_both_stop_and_trail_keeps_the_lower_floor() {
        let mut o = StopOrder { stop: 2_000_000, trail_bps: 500, ..order() };
        feed(&mut o, &[1_000_000; 2]);
        assert_eq!((o.reason, o.min_out), (STOP, 1_600_000));
        // the other way round: the trail is at 3.6e6, under the stop
        let mut o = StopOrder { stop: 3_800_000, trail_bps: 1_000, ..order() };
        feed(&mut o, &[1_000_000; 2]);
        assert_eq!((o.reason, o.min_out), (TRAIL, 2_880_000));
        // between the two, only the higher one is crossed
        let mut o = StopOrder { stop: 3_800_000, trail_bps: 1_000, ..order() };
        feed(&mut o, &[3_700_000; 2]);
        assert_eq!((o.reason, o.min_out), (STOP, 3_040_000));
    }

    #[test]
    fn moving_between_a_stop_and_a_trail_keeps_the_count() {
        let both = || StopOrder { stop: 3_600_000, trail_bps: 500, take: 4_400_000, ..order() };
        let mut o = both();
        assert_eq!(feed(&mut o, &[3_760_000, 3_560_000]), 2);
        assert_eq!((o.reason, o.min_out), (STOP, 2_880_000));
        let mut o = both();
        assert_eq!(feed(&mut o, &[3_560_000, 3_760_000]), 2);
        assert_eq!((o.reason, o.min_out), (TRAIL, 3_040_000));
        // a rise in between is the other direction
        let mut o = StopOrder { trail_bps: 5_000, stop: 2_500_000, take: 4_400_000, ..order() };
        assert_eq!(feed(&mut o, &[2_400_000, 4_400_000, 2_100_000]), 0);
        assert_eq!((o.hits, o.reason), (1, TRAIL));
    }

    #[test]
    fn a_fired_order_can_be_sold_for_ten_minutes_after_it_expires() {
        let o = order();
        assert!(!too_late(&o, 1_000) && !too_late(&o, 1_599));
        assert!(too_late(&o, 1_600));
        assert!(!too_late(&StopOrder { expiry: i64::MAX, ..order() }, 1_600));
    }

    #[test]
    fn it_expires_on_time_or_when_the_curve_closes_even_across_a_trigger() {
        for (complete, now) in [(false, 1_000), (true, 0)] {
            let mut o = StopOrder { stop: 3_800_000, confirm: 1, ..order() };
            step(&mut o, 0, complete, now, 10).unwrap();
            assert_eq!((o.status, o.reason, o.min_out), (EXPIRED, 0, 0));
        }
    }

    #[test]
    fn floors_and_large_numbers() {
        let o = StopOrder { stop: P, ..order() };
        assert_eq!(min_out(&o, STOP, 0), Some(4_000_000));
        assert_eq!(min_out(&o, STOP, 5_000), Some(2_000_000));
        assert_eq!(min_out(&o, STOP, 10_001), None);
        assert_eq!(min_out(&o, 0, 0), None);
        // nothing is not a floor
        assert_eq!(min_out(&StopOrder { stop: 1, amount: 1, ..order() }, STOP, 0), None);
        // amount x price passes u64 here, and the answer still fits
        assert_eq!(min_out(&StopOrder { stop: P, amount: u64::MAX, ..order() }, STOP, 0), Some(73_786_976_294_838));
        assert_eq!(min_out(&StopOrder { stop: u64::MAX, amount: u64::MAX, ..order() }, STOP, 0), None);
        // numbers that do not fit store nothing as fired
        let mut huge = StopOrder { take: u64::MAX, amount: u64::MAX, confirm: 1, ..order() };
        assert_eq!(step(&mut huge, u64::MAX, false, 0, 10), None);
        assert_eq!(huge.status, ARMED);
    }
}
