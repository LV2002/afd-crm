"use client";

import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatINR, formatINRCompact } from "@/lib/format/currency";

export interface TrendPoint {
  label: string;
  income: number;
  expense: number;
  net: number;
}

const INCOME = "#16a34a";
const EXPENSE = "#dc2626";
const NET = "#2563eb";

/**
 * Money in and out over the period, one pair of bars per day, week or month,
 * with the net as a line. One axis, because all three are rupees: a second
 * scale is how a bad month is made to look fine.
 *
 * The table underneath is for screen readers and for anybody who wants to
 * quote a figure.
 */
export function TrendChart({ points }: { points: TrendPoint[] }) {
  if (points.length === 0) return null;
  return (
    <figure className="m-0 flex flex-col gap-2">
      <div className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} opacity={0.3} />
            <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" minTickGap={16} />
            <YAxis tick={{ fontSize: 11 }} width={56} tickFormatter={(v: number) => formatINRCompact(v)} />
            <Tooltip
              formatter={(value, name) => [formatINR(Number(value)), String(name)]}
              contentStyle={{ fontSize: 12, borderRadius: 8 }}
            />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar dataKey="income" name="Income" fill={INCOME} radius={[3, 3, 0, 0]} />
            <Bar dataKey="expense" name="Expense" fill={EXPENSE} radius={[3, 3, 0, 0]} />
            <Line dataKey="net" name="Net" stroke={NET} strokeWidth={2} dot={points.length <= 31} type="monotone" />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <table className="sr-only">
        <caption>Income, expense and net for each period</caption>
        <thead>
          <tr>
            <th>Period</th>
            <th>Income</th>
            <th>Expense</th>
            <th>Net</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.label}>
              <td>{p.label}</td>
              <td>{formatINR(p.income)}</td>
              <td>{formatINR(p.expense)}</td>
              <td>{formatINR(p.net)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
