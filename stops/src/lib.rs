// Stops for pump.fun curve coins, devnet only. Coins wait in a vault the program holds; a rollup crank reads
// the coin's own curve; crossing a trigger brings the order back to Solana, where the coins are sold.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::{invoke, invoke_signed},
    sysvar::SysvarId,
};
use anchor_lang::InstructionData;
use ephemeral_rollups_sdk::anchor::{delegate, ephemeral};
use ephemeral_rollups_sdk::consts::{EPHEMERAL_VAULT_ID, MAGIC_CONTEXT_ID, MAGIC_PROGRAM_ID};
use ephemeral_rollups_sdk::cpi::{delegate_account_with_actions, DelegateAccounts, DelegateConfig, DELEGATION_PROGRAM_ID};
use ephemeral_rollups_sdk::crank::hydra::{ephemeral as hydra, find_ephemeral_crank_pda, require_hydra_crank, CreateArgs};
use ephemeral_rollups_sdk::dlp_api::compact::ClearText;
use ephemeral_rollups_sdk::ephem::{CallHandler, FoldableIntentBuilder, MagicIntentBundleBuilder};
use ephemeral_rollups_sdk::ephemeral_accounts::rent as ephemeral_rent;
use ephemeral_rollups_sdk::{ActionArgs, ShortAccountMeta};
use hydra_api::instruction::{SchedMeta, ScheduledIx};
use hydra_api::state::{crank_account_size, region_len_for};

pub mod rules;
use rules::*;

declare_id!("3eicgWNjbwRwJiGAxVLNZSM24bE56XuUVyLSBhzoXes5");

// the devnet rollup every order goes to, and the account it collects commit fees in
pub const VALIDATOR: Pubkey = pubkey!("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
pub const FEE_VAULT: Pubkey = pubkey!("5SRuhQybZ3FqmymaxoipqnieGZ5bNnrQqYwUZSRoCCZQ");

pub const PUMP: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_GLOBAL: Pubkey = pubkey!("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
const PUMP_EVENTS: Pubkey = pubkey!("Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1");
const PUMP_FEES: Pubkey = pubkey!("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const PUMP_FEE_CONFIG: Pubkey = pubkey!("8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt");
// pump.fun checks these two itself; the automatic sale uses them, a direct sell() may pass others it accepts
const PUMP_FEE_RECIPIENT: Pubkey = pubkey!("68yFSZxzLWJXkxxRGydZ63C6mHx1NLEDWmwN9Lb5yySg");
const PUMP_BUYBACK: Pubkey = pubkey!("5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD");
const PUMP_SELL: [u8; 8] = [0x33, 0xe6, 0x85, 0xa4, 0x01, 0x7f, 0x83, 0xad];
const CURVE_TAG: [u8; 8] = [0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60];

pub const TOKEN: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const CRANK_SEED: [u8; 32] = [1; 32];
const TICK_UNITS: u32 = 400_000;
const SELL_UNITS: u32 = 300_000;
const REFUND_UNITS: u32 = 150_000;
const MAX_LIFE: i64 = 30 * 86_400;

#[ephemeral]
#[program]
pub mod caltab_stops {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    pub fn arm(ctx: Context<Arm>, id: u64, amount: u64, stop: u64, take: u64, trail_bps: u16, floor_bps: u16, confirm: u8, expiry: i64, interval: u16) -> Result<()> {
        let a = &ctx.accounts;
        let now = Clock::get()?.unix_timestamp;
        let (mint, vault, order) = (a.mint.key(), a.vault.key(), a.order.key());
        let curve = read_curve(&a.curve, &mint)?;
        require!(!curve.complete && curve.plain, Fault::Curve);
        require!(id < 1 << 48, Fault::BadId);
        require!(amount > 0, Fault::BadAmount);
        require!(stop > 0 || take > 0 || trail_bps > 0, Fault::NoTrigger);
        require!(stop < curve.price && (take == 0 || take > curve.price) && (trail_bps as u128) < BPS, Fault::BadTrigger);
        require!(floor_bps <= MAX_FLOOR, Fault::BadFloor);
        require!((1..=10).contains(&confirm) && interval > 0, Fault::BadSchedule);
        require!(expiry > now && expiry - now <= MAX_LIFE, Fault::BadExpiry);
        require_keys_eq!(a.vault_ata.key(), token_account(&vault, &mint), Fault::WrongAccount);

        ctx.accounts.order.set_inner(StopOrder {
            owner: a.owner.key(), id, mint, amount, stop, take, trail_bps, floor_bps, confirm, hits: 0,
            high: curve.price, armed_price: curve.price, fired_price: 0, min_out: 0, expiry, interval,
            crank: Pubkey::default(), ticks: 0, status: ARMED, reason: 0, proceeds: 0, bump: ctx.bumps.order, last_slot: 0,
        });
        // a floor that does not fit, or rounds to nothing, is refused now and not when the price crosses
        for (reason, set) in [(STOP, stop > 0), (TAKE, take > 0), (TRAIL, trail_bps > 0)] {
            require!(!set || min_out(&ctx.accounts.order, reason, floor_bps).is_some(), Fault::BadAmount);
        }

        let a = &ctx.accounts;
        // the order pays its crank's rent in the rollup, where the user's wallet cannot
        let (metas, data) = tick_template(&order, &a.curve.key());
        let crank_rent = ephemeral_rent(crank_account_size(region_len_for(metas.len(), data.len())) as u32);
        pay(&a.owner, &a.order.to_account_info(), &a.system_program, crank_rent, &[])?;
        // create-if-missing, because anyone can make this account before us
        invoke(
            &Instruction {
                program_id: ATA,
                accounts: vec![
                    AccountMeta::new(a.owner.key(), true),
                    AccountMeta::new(a.vault_ata.key(), false),
                    AccountMeta::new_readonly(vault, false),
                    AccountMeta::new_readonly(mint, false),
                    AccountMeta::new_readonly(a.system_program.key(), false),
                    AccountMeta::new_readonly(TOKEN, false),
                ],
                data: vec![1],
            },
            &[a.owner.to_account_info(), a.vault_ata.to_account_info(), a.vault.to_account_info(), a.mint.to_account_info(), a.system_program.to_account_info(), a.token_program.to_account_info(), a.ata_program.to_account_info()],
        )?;
        move_coins(&a.owner_ata, &a.vault_ata, &a.owner, amount, &[])?;
        require!(coins(&a.vault_ata, &vault, &mint)? >= amount, Fault::BadAmount);
        msg!("caltab:{:012x}", id);
        Ok(())
    }

    // Hands the order to the rollup, which runs start() there as part of taking it.
    pub fn delegate(ctx: Context<Delegate>) -> Result<()> {
        let a = &ctx.accounts;
        require_keys_eq!(*a.pda.owner, crate::ID, Fault::WrongAccount);
        let order = load(&a.pda)?;
        require_keys_eq!(order.owner, a.payer.key(), Fault::NotOwner);
        require!(order.status == ARMED && order.crank == Pubkey::default(), Fault::WrongStatus);
        let key = a.pda.key();
        let start = Instruction {
            program_id: crate::ID,
            accounts: vec![
                AccountMeta::new(key, false),
                AccountMeta::new(crank_of(&key), false),
                AccountMeta::new(EPHEMERAL_VAULT_ID, false),
                AccountMeta::new_readonly(MAGIC_PROGRAM_ID, false),
                AccountMeta::new_readonly(hydra_api::ephemeral::ID, false),
            ],
            data: crate::instruction::Start {}.data(),
        };
        delegate_account_with_actions(
            DelegateAccounts {
                payer: &a.payer, pda: &a.pda, owner_program: &a.owner_program, buffer: &a.buffer_pda,
                delegation_record: &a.delegation_record_pda, delegation_metadata: &a.delegation_metadata_pda,
                delegation_program: &a.delegation_program, system_program: &a.system_program,
            },
            &[b"stop", order.owner.as_ref(), &order.id.to_le_bytes()],
            DelegateConfig { validator: Some(VALIDATOR), ..Default::default() },
            vec![start].cleartext(),
            &[],
        )?;
        Ok(())
    }

    // Anyone may send this, once: everything it schedules comes from the stored order.
    pub fn start(ctx: Context<Start>) -> Result<()> {
        let a = &ctx.accounts;
        let info = a.order.to_account_info();
        require!(a.order.status == ARMED && a.order.crank == Pubkey::default(), Fault::WrongStatus);
        require_keys_eq!(a.crank.key(), crank_of(info.key), Fault::WrongAccount);
        let (metas, data) = tick_template(info.key, &curve_of(&a.order.mint));
        let interval = a.order.interval as u64;
        let (owner, id, bump) = (a.order.owner, a.order.id.to_le_bytes(), [a.order.bump]);
        hydra::create(
            &info, &a.crank, &a.vault, &a.magic_program,
            &CreateArgs {
                seed: CRANK_SEED,
                authority: info.key.to_bytes(),
                start_slot: Clock::get()?.slot + interval,
                interval_slots: interval,
                remaining: 0, // no end: it stops being able to run once the order leaves the rollup
                priority_tip: 0,
                cu_limit: TICK_UNITS,
                scheduled: &[ScheduledIx { program_id: crate::ID.to_bytes(), metas: &metas, data: &data }],
            },
            &[&[b"stop", owner.as_ref(), &id, &bump]],
        )?;
        ctx.accounts.order.crank = ctx.accounts.crank.key();
        Ok(())
    }

    pub fn tick(ctx: Context<Tick>) -> Result<()> {
        let a = &ctx.accounts;
        require_keys_eq!(*a.order.owner, crate::ID, Fault::WrongAccount);
        let mut order = load(&a.order)?;
        require!(order.status == ARMED && order.crank != Pubkey::default(), Fault::WrongStatus);
        require_hydra_crank(&a.instructions, &order.crank, 0)?;
        let curve = read_curve(&a.curve, &order.mint)?;
        let clock = Clock::get()?;
        step(&mut order, curve.price, curve.complete, clock.unix_timestamp, clock.slot).ok_or(Fault::Overflow)?;
        save(&a.order, &order)?;
        let action = match order.status {
            FIRED => sell_action(a.order.key, &order, a.curve.key, &curve.creator),
            EXPIRED => refund_action(a.order.key, &order),
            _ => return Ok(()),
        };
        leave(&a.order, &order, &a.magic_context, &a.magic_program, &a.fee_vault, action)
    }

    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let a = &ctx.accounts;
        require_keys_eq!(*a.order.owner, crate::ID, Fault::WrongAccount);
        let mut order = load(&a.order)?;
        require_keys_eq!(order.owner, a.owner.key(), Fault::NotOwner);
        require!(order.status == ARMED, Fault::WrongStatus);
        order.status = CANCELLED;
        (order.reason, order.hits) = (0, 0);
        save(&a.order, &order)?;
        // an order whose crank was never made can still be cancelled
        if order.crank != Pubkey::default() {
            require_keys_eq!(a.crank.key(), order.crank, Fault::WrongAccount);
            if *a.crank.owner == hydra_api::ephemeral::ID {
                hydra::cancel(&a.order, &a.crank, &a.order, &a.vault, &a.magic_program, &[&[b"stop", order.owner.as_ref(), &order.id.to_le_bytes(), &[order.bump]]])?;
            }
        }
        leave(&a.order, &order, &a.magic_context, &a.magic_program, &a.fee_vault, refund_action(a.order.key, &order))
    }

    // Anyone may send this. Where the SOL goes and the least it may be are both in the order.
    pub fn sell(ctx: Context<Sell>) -> Result<()> {
        let a = &ctx.accounts;
        let order = &a.order;
        let (mint, vault, key) = (order.mint, a.vault.key(), order.key());
        require!(order.status == FIRED && !too_late(order, Clock::get()?.unix_timestamp), Fault::WrongStatus);
        require_keys_eq!(key, order_of(order), Fault::WrongAccount);
        require_keys_eq!(a.owner.key(), order.owner, Fault::NotOwner);
        require_keys_eq!(a.mint.key(), mint, Fault::WrongAccount);
        let creator = read_curve(&a.curve, &mint)?.creator;
        require_keys_eq!(a.creator_vault.key(), creator_vault(&creator), Fault::WrongAccount);
        require_keys_eq!(a.curve_ata.key(), token_account(a.curve.key, &mint), Fault::WrongAccount);
        require_keys_eq!(a.curve_v2.key(), curve_v2(&mint), Fault::WrongAccount);
        require_keys_eq!(a.vault_ata.key(), token_account(&vault, &mint), Fault::WrongAccount);
        // the whole balance, so that coins sent in by someone else cannot keep the account open
        let amount = coins(&a.vault_ata, &vault, &mint)?;
        require!(amount >= order.amount, Fault::BadAmount);

        let bump = [ctx.bumps.vault];
        let seeds: &[&[&[u8]]] = &[&[b"vault", key.as_ref(), &bump]];
        let before = a.vault.lamports();
        let mut data = PUMP_SELL.to_vec();
        data.extend_from_slice(&amount.to_le_bytes());
        data.extend_from_slice(&order.min_out.to_le_bytes());
        let infos = [
            a.global.to_account_info(), a.fee_recipient.to_account_info(), a.mint.to_account_info(), a.curve.to_account_info(),
            a.curve_ata.to_account_info(), a.vault_ata.to_account_info(), a.vault.to_account_info(), a.system_program.to_account_info(),
            a.creator_vault.to_account_info(), a.token_program.to_account_info(), a.event_authority.to_account_info(), a.pump_program.to_account_info(),
            a.fee_config.to_account_info(), a.fee_program.to_account_info(), a.curve_v2.to_account_info(), a.buyback.to_account_info(),
        ];
        let writable = [1, 3, 4, 5, 6, 8, 14, 15];
        let accounts = infos.iter().enumerate().map(|(i, info)| AccountMeta { pubkey: *info.key, is_signer: i == 6, is_writable: writable.contains(&i) }).collect();
        invoke_signed(&Instruction { program_id: PUMP, accounts, data }, &infos, seeds)?;
        let proceeds = a.vault.lamports().checked_sub(before).ok_or(Fault::Overflow)?;
        require!(proceeds >= order.min_out, Fault::BelowFloor);
        close_coins(&a.vault_ata, &a.owner, &a.vault, seeds)?;
        pay(&a.vault, &a.owner, &a.system_program, a.vault.lamports(), seeds)?;

        let order = &mut ctx.accounts.order;
        order.proceeds = proceeds;
        order.status = SOLD;
        msg!("caltab:{:012x}", order.id);
        Ok(())
    }

    pub fn set_floor(ctx: Context<SetFloor>, floor_bps: u16) -> Result<()> {
        let order = &mut ctx.accounts.order;
        require_keys_eq!(order.owner, ctx.accounts.owner.key(), Fault::NotOwner);
        require!(order.status == FIRED, Fault::WrongStatus);
        require!(floor_bps <= MAX_FLOOR, Fault::BadFloor);
        order.min_out = min_out(order, order.reason, floor_bps).ok_or(Fault::Overflow)?;
        order.floor_bps = floor_bps;
        Ok(())
    }

    // The coins can only go to the owner. The owner may ask at any time, even while the rollup holds the order;
    // anyone may once it is cancelled or expired, or fired and either too late to sell or on a curve that has closed.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let a = &ctx.accounts;
        let ours = *a.order.owner == crate::ID;
        require!(ours || *a.order.owner == DELEGATION_PROGRAM_ID, Fault::WrongAccount);
        // owner, id, mint and amount never change, so the copy Solana keeps while the rollup works is good for them
        let mut order = load(&a.order)?;
        let (mint, vault, key) = (order.mint, a.vault.key(), a.order.key());
        require_keys_eq!(key, order_of(&order), Fault::WrongAccount);
        require_keys_eq!(a.owner.key(), order.owner, Fault::NotOwner);
        if !a.owner.is_signer {
            let open = match order.status {
                CANCELLED | EXPIRED => true,
                FIRED => too_late(&order, Clock::get()?.unix_timestamp) || read_curve(&a.curve, &mint)?.complete,
                _ => false,
            };
            require!(ours && open, Fault::NotOwner);
        }
        require_keys_eq!(a.vault_ata.key(), token_account(&vault, &mint), Fault::WrongAccount);
        require_keys_eq!(a.owner_ata.key(), token_account(&order.owner, &mint), Fault::WrongAccount);
        coins(&a.owner_ata, &order.owner, &mint)?;
        let bump = [ctx.bumps.vault];
        let seeds: &[&[&[u8]]] = &[&[b"vault", key.as_ref(), &bump]];
        move_coins(&a.vault_ata, &a.owner_ata, &a.vault, coins(&a.vault_ata, &vault, &mint)?, seeds)?;
        close_coins(&a.vault_ata, &a.owner, &a.vault, seeds)?;
        // an order that was sold stays sold: a later refund only returns coins sent here by mistake
        if ours && order.status != SOLD {
            order.status = REFUNDED;
            save(&a.order, &order)?;
        }
        msg!("caltab:{:012x}", order.id);
        Ok(())
    }
}

fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
fn order_of(o: &StopOrder) -> Pubkey {
    pda(&[b"stop", o.owner.as_ref(), &o.id.to_le_bytes()], &crate::ID)
}
fn vault_of(order: &Pubkey) -> Pubkey {
    pda(&[b"vault", order.as_ref()], &crate::ID)
}
fn token_account(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    pda(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA)
}
fn curve_of(mint: &Pubkey) -> Pubkey {
    pda(&[b"bonding-curve", mint.as_ref()], &PUMP)
}
fn curve_v2(mint: &Pubkey) -> Pubkey {
    pda(&[b"bonding-curve-v2", mint.as_ref()], &PUMP)
}
fn creator_vault(creator: &Pubkey) -> Pubkey {
    pda(&[b"creator-vault", creator.as_ref()], &PUMP)
}
fn crank_of(order: &Pubkey) -> Pubkey {
    Pubkey::new_from_array(find_ephemeral_crank_pda(&order.to_bytes(), &CRANK_SEED).0.to_bytes())
}

// Checks the account's type only; the caller checks who owns it.
fn load(info: &AccountInfo) -> Result<StopOrder> {
    StopOrder::try_deserialize(&mut &info.try_borrow_data()?[..])
}
fn save(info: &AccountInfo, order: &StopOrder) -> Result<()> {
    order.try_serialize(&mut &mut info.try_borrow_mut_data()?[..])
}

struct Curve {
    price: u64,
    complete: bool,
    // no mayhem mode and no cashback, whose sales need accounts we do not pass, and priced in SOL
    plain: bool,
    creator: Pubkey,
}

// The coin's own curve, checked by address, owner and type.
fn read_curve(curve: &AccountInfo, mint: &Pubkey) -> Result<Curve> {
    require_keys_eq!(*curve.key, curve_of(mint), Fault::WrongAccount);
    require_keys_eq!(*curve.owner, PUMP, Fault::WrongAccount);
    let data = curve.try_borrow_data()?;
    require!(data.len() >= 81 && data[..8] == CURVE_TAG, Fault::Curve);
    let number = |at: usize| u64::from_le_bytes(data[at..at + 8].try_into().unwrap());
    let complete = data[48] != 0;
    // a finished curve is emptied, so it has no price
    let price = if complete { 0 } else { price(number(16), number(8)).ok_or(Fault::Curve)? };
    let plain = data[81..data.len().min(115)].iter().all(|b| *b == 0);
    Ok(Curve { price, complete, plain, creator: Pubkey::new_from_array(data[49..81].try_into().unwrap()) })
}

// How many coins a token account holds, once it is known to be this owner's account for this coin.
fn coins(account: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> Result<u64> {
    require_keys_eq!(*account.owner, TOKEN, Fault::WrongAccount);
    let data = account.try_borrow_data()?;
    require!(data.len() >= 72 && data[..32] == mint.to_bytes() && data[32..64] == owner.to_bytes(), Fault::WrongAccount);
    Ok(u64::from_le_bytes(data[64..72].try_into().unwrap()))
}

fn move_coins<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, authority: &AccountInfo<'a>, amount: u64, seeds: &[&[&[u8]]]) -> Result<()> {
    let mut data = vec![3];
    data.extend_from_slice(&amount.to_le_bytes());
    token(from, to, authority, data, seeds)
}
fn close_coins<'a>(account: &AccountInfo<'a>, to: &AccountInfo<'a>, authority: &AccountInfo<'a>, seeds: &[&[&[u8]]]) -> Result<()> {
    token(account, to, authority, vec![9], seeds)
}
fn token<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, authority: &AccountInfo<'a>, data: Vec<u8>, seeds: &[&[&[u8]]]) -> Result<()> {
    let accounts = vec![AccountMeta::new(*from.key, false), AccountMeta::new(*to.key, false), AccountMeta::new_readonly(*authority.key, true)];
    Ok(invoke_signed(&Instruction { program_id: TOKEN, accounts, data }, &[from.clone(), to.clone(), authority.clone()], seeds)?)
}
fn pay<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, system: &AccountInfo<'a>, lamports: u64, seeds: &[&[&[u8]]]) -> Result<()> {
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend_from_slice(&lamports.to_le_bytes());
    let accounts = vec![AccountMeta::new(*from.key, true), AccountMeta::new(*to.key, false)];
    Ok(invoke_signed(&Instruction { program_id: *system.key, accounts, data }, &[from.clone(), to.clone(), system.clone()], seeds)?)
}

fn tick_template(order: &Pubkey, curve: &Pubkey) -> ([SchedMeta; 6], Vec<u8>) {
    (
        [
            SchedMeta::writable(order.to_bytes()),
            SchedMeta::readonly(curve.to_bytes()),
            SchedMeta::readonly(Instructions::id().to_bytes()),
            SchedMeta::readonly(MAGIC_PROGRAM_ID.to_bytes()),
            SchedMeta::writable(MAGIC_CONTEXT_ID.to_bytes()),
            SchedMeta::writable(FEE_VAULT.to_bytes()),
        ],
        crate::instruction::Tick {}.data(),
    )
}

type Action = (Vec<ShortAccountMeta>, Vec<u8>, u32);

// Commits the order and gives it back to Solana, with the instruction to run there right after. The order must
// already be written, and must not be written again: from here on it is not ours.
fn leave<'a>(info: &AccountInfo<'a>, order: &StopOrder, context: &AccountInfo<'a>, magic: &AccountInfo<'a>, fees: &AccountInfo<'a>, (accounts, data, compute_units): Action) -> Result<()> {
    MagicIntentBundleBuilder::new(info.clone(), context.clone(), magic.clone())
        .magic_fee_vault(fees.clone())
        .commit_and_undelegate(&[info.clone()])
        .add_post_undelegate_actions([CallHandler { args: ActionArgs::new(data), compute_units, escrow_authority: info.clone(), destination_program: crate::ID, accounts }])
        .build_and_invoke_signed(&[&[b"stop", order.owner.as_ref(), &order.id.to_le_bytes(), &[order.bump]]])?;
    Ok(())
}

fn short(pubkey: Pubkey, is_writable: bool) -> ShortAccountMeta {
    ShortAccountMeta { pubkey: pubkey.to_bytes().into(), is_writable }
}

fn sell_action(key: &Pubkey, o: &StopOrder, curve: &Pubkey, creator: &Pubkey) -> Action {
    let vault = vault_of(key);
    let accounts = vec![
        short(*key, true), short(o.owner, true), short(vault, true), short(PUMP_GLOBAL, false), short(PUMP_FEE_RECIPIENT, true),
        short(o.mint, false), short(*curve, true), short(token_account(curve, &o.mint), true), short(token_account(&vault, &o.mint), true),
        short(System::id(), false), short(creator_vault(creator), true), short(TOKEN, false), short(PUMP_EVENTS, false), short(PUMP, false),
        short(PUMP_FEE_CONFIG, false), short(PUMP_FEES, false), short(curve_v2(&o.mint), true), short(PUMP_BUYBACK, true),
    ];
    (accounts, crate::instruction::Sell {}.data(), SELL_UNITS)
}

fn refund_action(key: &Pubkey, o: &StopOrder) -> Action {
    let vault = vault_of(key);
    let accounts = vec![
        short(*key, true), short(o.owner, true), short(vault, false), short(token_account(&vault, &o.mint), true),
        short(token_account(&o.owner, &o.mint), true), short(curve_of(&o.mint), false), short(TOKEN, false),
    ];
    (accounts, crate::instruction::Refund {}.data(), REFUND_UNITS)
}

#[account]
#[derive(InitSpace, Debug)]
pub struct StopOrder {
    pub owner: Pubkey,
    pub id: u64,
    pub mint: Pubkey,
    pub amount: u64,
    pub stop: u64,
    pub take: u64,
    pub trail_bps: u16,
    pub floor_bps: u16,
    pub confirm: u8,
    pub hits: u8,
    pub high: u64,
    pub armed_price: u64,
    pub fired_price: u64,
    pub min_out: u64,
    pub expiry: i64,
    pub interval: u16,
    pub crank: Pubkey,
    pub ticks: u64,
    pub status: u8,
    pub reason: u8,
    pub proceeds: u64,
    pub bump: u8,
    pub last_slot: u64,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct Arm<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + StopOrder::INIT_SPACE, seeds = [b"stop", owner.key().as_ref(), &id.to_le_bytes()], bump)]
    pub order: Account<'info, StopOrder>,
    /// CHECK: the coin; its curve must exist and its token accounts must be this mint's
    #[account(owner = TOKEN)]
    pub mint: UncheckedAccount<'info>,
    /// CHECK: this order's vault authority, which holds no data
    #[account(seeds = [b"vault", order.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: checked against the vault and the mint
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: the token program takes coins from it only with the owner's signature
    #[account(mut)]
    pub owner_ata: UncheckedAccount<'info>,
    /// CHECK: checked when read
    pub curve: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = TOKEN)]
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = ATA)]
    pub ata_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct Delegate<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: loaded and checked in the handler
    #[account(mut, del)]
    pub pda: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Start<'info> {
    #[account(mut)]
    pub order: Account<'info, StopOrder>,
    /// CHECK: checked against the order
    #[account(mut)]
    pub crank: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = hydra_api::ephemeral::ID)]
    pub hydra_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Tick<'info> {
    /// CHECK: loaded and checked in the handler; it stops being ours before the handler ends
    #[account(mut)]
    pub order: UncheckedAccount<'info>,
    /// CHECK: checked when read
    pub curve: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = Instructions::id())]
    pub instructions: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = MAGIC_CONTEXT_ID)]
    pub magic_context: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = FEE_VAULT)]
    pub fee_vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    pub owner: Signer<'info>,
    /// CHECK: loaded and checked in the handler; it stops being ours before the handler ends
    #[account(mut)]
    pub order: UncheckedAccount<'info>,
    /// CHECK: checked against the order
    #[account(mut)]
    pub crank: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = EPHEMERAL_VAULT_ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = hydra_api::ephemeral::ID)]
    pub hydra_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = MAGIC_CONTEXT_ID)]
    pub magic_context: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(mut, address = FEE_VAULT)]
    pub fee_vault: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Sell<'info> {
    #[account(mut)]
    pub order: Account<'info, StopOrder>,
    /// CHECK: must be the stored owner
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: this order's vault authority
    #[account(mut, seeds = [b"vault", order.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = PUMP_GLOBAL)]
    pub global: UncheckedAccount<'info>,
    /// CHECK: pump.fun checks it
    #[account(mut)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: must be the stored mint
    pub mint: UncheckedAccount<'info>,
    /// CHECK: must be the mint's curve
    #[account(mut)]
    pub curve: UncheckedAccount<'info>,
    /// CHECK: must be the curve's account for the mint
    #[account(mut)]
    pub curve_ata: UncheckedAccount<'info>,
    /// CHECK: must be the vault's account for the mint
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: must belong to the creator the curve names now
    #[account(mut)]
    pub creator_vault: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = TOKEN)]
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = PUMP_EVENTS)]
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = PUMP)]
    pub pump_program: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = PUMP_FEE_CONFIG)]
    pub fee_config: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = PUMP_FEES)]
    pub fee_program: UncheckedAccount<'info>,
    /// CHECK: must be the mint's
    #[account(mut)]
    pub curve_v2: UncheckedAccount<'info>,
    /// CHECK: pump.fun checks it
    #[account(mut)]
    pub buyback: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SetFloor<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub order: Account<'info, StopOrder>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    /// CHECK: loaded and checked in the handler, because the rollup may be holding it
    #[account(mut)]
    pub order: UncheckedAccount<'info>,
    /// CHECK: must be the stored owner, who may or may not have signed
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: this order's vault authority
    #[account(seeds = [b"vault", order.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must be the vault's account for the mint
    #[account(mut)]
    pub vault_ata: UncheckedAccount<'info>,
    /// CHECK: must be the owner's account for the mint
    #[account(mut)]
    pub owner_ata: UncheckedAccount<'info>,
    /// CHECK: checked when read
    pub curve: UncheckedAccount<'info>,
    /// CHECK: fixed address
    #[account(address = TOKEN)]
    pub token_program: UncheckedAccount<'info>,
}

#[error_code]
pub enum Fault {
    #[msg("an account is not the one this order names")]
    WrongAccount,
    #[msg("only the owner of the order may do this")]
    NotOwner,
    #[msg("the order is not in a state that allows this")]
    WrongStatus,
    #[msg("this coin has no open curve of the plain kind")]
    Curve,
    #[msg("the order number is too large")]
    BadId,
    #[msg("the amount is too small, or too large to work out")]
    BadAmount,
    #[msg("set a stop, a take or a trail")]
    NoTrigger,
    #[msg("a stop goes below the price now, a take above it, and a trail under 100%")]
    BadTrigger,
    #[msg("the floor can be at most 50% under the trigger")]
    BadFloor,
    #[msg("confirm must be 1 to 10 and interval at least 1")]
    BadSchedule,
    #[msg("expiry must be in the next 30 days")]
    BadExpiry,
    #[msg("the numbers do not fit")]
    Overflow,
    #[msg("the sale would return less than the floor")]
    BelowFloor,
}

#[cfg(test)]
mod tests {
    use super::*;

    // PULSE's curve on devnet, up to the end of its quote mint, with one byte changed
    fn reading(change: Option<(usize, u8)>, owner: Pubkey) -> Result<Curve> {
        let mint = pubkey!("AX8THq4kE2utvd22KPJTau1ZKx92VzFw8SRUoyWYZXBg");
        let mut data = CURVE_TAG.to_vec();
        for n in [280_380_317_853_082u64, 1_148_088_616, 480_317_853_082, 848_088_616, 1_000_000_000_000_000] {
            data.extend_from_slice(&n.to_le_bytes());
        }
        data.push(0);
        data.extend_from_slice(&[7; 32]);
        data.extend_from_slice(&[0; 34]);
        assert_eq!(data.len(), 115);
        if let Some((at, value)) = change {
            data[at] = value;
        }
        let (key, mut lamports) = (curve_of(&mint), 1);
        let info = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false);
        read_curve(&info, &mint)
    }

    #[test]
    fn a_curve_is_read_by_owner_and_type_and_only_plain_ones_are_plain() {
        let pulse = reading(None, PUMP).unwrap();
        assert!(pulse.plain && !pulse.complete && pulse.price == 4_094_754 && pulse.creator == Pubkey::new_from_array([7; 32]));
        for at in [81, 82, 83, 114] {
            assert!(!reading(Some((at, 1)), PUMP).unwrap().plain);
        }
        let closed = reading(Some((48, 1)), PUMP).unwrap();
        assert!(closed.complete && closed.price == 0);
        assert!(reading(Some((0, 1)), PUMP).is_err() && reading(None, TOKEN).is_err());
    }
}
