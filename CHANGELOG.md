# Changelog

## 0.5.0

`loadEconomics` reports direct ad-attributed orders in `totalDirectOrders` and
order conversion rate (orders / clicks, percent) in `avgCr`. Consumers of the
unit count and units-per-click percentage should read `totalDirectUnits` and
`avgUnitsPerClickPct`.

Read `totalHaloRevIn` for halo revenue received by the ASIN and
`totalHaloRevOut` for halo revenue credited to its advertising.
`totalHaloUnitsIn` and `totalHaloUnitsOut` report the corresponding units.
The ambiguous `totalHaloRev` key is replaced by these directional revenue keys.

The profitability fields in `economics` divide by direct ad-attributed units,
and their names now say so: `avgAdCostPerSale` is `avgAdCostPerUnit`,
`netPerAdSaleNoHalo` is `netPerAdUnitNoHalo`, `haloProfitPerAdSale` is
`haloProfitPerAdUnit` and `netPerAdSaleWithHalo` is `netPerAdUnitWithHalo`.
`haloProfitPerAdUnit` and `netPerAdUnitWithHalo` value halo-out revenue
at the advertised ASIN's own net margin. Calculate ad cost per unit from
`totalSpend / totalDirectUnits` when units are positive (otherwise zero).
