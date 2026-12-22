// The trigger maths, with no accounts in it. A price is lamports x 1e12 per raw token unit.
use crate::StopOrder;

pub const SCALE: u128 = 1_000_000_000_000;
pub const BPS: u128 = 10_000;
pub const MAX_FLOOR: u16 = 5_000;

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

// The trigger this price is across, or 0. A stop comes first, so that a fall past both a stop and a trail
// is measured from the lower of the two and can still sell.
fn crossed(o: &StopOrder, price: u64) -> Option<u8> {
    Some(if o.stop > 0 && price <= o.stop {
        STOP
    } else if o.trail_bps > 0 && price <= level(o, TRAIL)? {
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
    o.hits = match reason {
        0 => 0,
        r if r == o.reason => o.hits.checked_add(1)?,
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
