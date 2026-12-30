type Digit = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
type NonZero = Exclude<Digit, '0'>
type Minute = Digit | `${'0' | '1' | '2' | '3' | '4' | '5'}${Digit}`
type Hour = Digit | `${'0' | '1'}${Digit}` | `2${'0' | '1' | '2' | '3'}`
type DayOfMonth = NonZero | `0${NonZero}` | `${'1' | '2'}${Digit}` | '30' | '31'
type MonthName =
  | 'JAN'
  | 'FEB'
  | 'MAR'
  | 'APR'
  | 'MAY'
  | 'JUN'
  | 'JUL'
  | 'AUG'
  | 'SEP'
  | 'OCT'
  | 'NOV'
  | 'DEC'
type Month = NonZero | `0${NonZero}` | '10' | '11' | '12' | MonthName
type WeekdayName = 'SUN' | 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT'
type Weekday = Exclude<Digit, '8' | '9'> | `0${Exclude<Digit, '8' | '9'>}`
type DayOfWeek = Weekday | WeekdayName
type Step = Exclude<Minute, '0' | `0${Digit}`> | `${6 | 7 | 8 | 9}${Digit}`

/**
 * Whether an item of a list is `*`, a value or a range, with a step or without
 */
type IsItem<
  TItem extends string,
  TValue extends string
> = TItem extends `${infer TRange}/${infer TStep}`
  ? TStep extends Step
    ? TRange extends '*' | `${string}-${string}`
      ? IsItem<TRange, TValue>
      : false
    : false
  : TItem extends '*'
    ? true
    : TItem extends `${infer TFrom}-${infer TTo}`
      ? [Uppercase<TFrom>, Uppercase<TTo>] extends [TValue, TValue]
        ? true
        : false
      : Uppercase<TItem> extends TValue
        ? true
        : false

type IsField<
  TField extends string,
  TValue extends string
> = TField extends `${infer TItem},${infer TRest}`
  ? IsItem<TItem, TValue> extends true
    ? IsField<TRest, TValue>
    : false
  : IsItem<TField, TValue>

type WrongNumberOfFields =
  'A cron expression has 5 fields with a space between them: minute, hour, day of month, month and day of week'

/**
 * A cron expression, as the compiler checks it: the expression itself, or a text that says what's wrong with it, which
 * nothing matches. Only one the compiler knows is checked. Any other, such as one from a setting, is checked when the
 * schedule is defined.
 * @example
 * type Nightly = CronExpression<'0 2 * * *'> // '0 2 * * *'
 * type Mistake = CronExpression<'0 25 * * *'> // "25" isn't a cron hour
 */
export type CronExpression<TCron extends string> =
  // Only a literal isn't an index signature as a key. A computed or branded string is one.
  {} extends Record<TCron, 1>
    ? TCron
    : TCron extends `${infer TMinute} ${infer THour} ${infer TDay} ${infer TMonth} ${infer TWeekday}`
      ? TWeekday extends `${string} ${string}`
        ? WrongNumberOfFields
        : IsField<TMinute, Minute> extends false
          ? `"${TMinute}" isn't a cron minute`
          : IsField<THour, Hour> extends false
            ? `"${THour}" isn't a cron hour`
            : IsField<TDay, DayOfMonth> extends false
              ? `"${TDay}" isn't a cron day of the month`
              : IsField<TMonth, Month> extends false
                ? `"${TMonth}" isn't a cron month`
                : IsField<TWeekday, DayOfWeek> extends false
                  ? `"${TWeekday}" isn't a cron day of the week`
                  : TCron
      : WrongNumberOfFields
