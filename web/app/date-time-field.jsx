// Campo de data + hora para os períodos de campanha (substitui o <input type="datetime-local">,
// que segue o idioma do navegador: MM/DD, AM/PM — fácil marcar 12/11 achando que é 12 de
// novembro e salvar 11 de dezembro).
//
// Tudo no FUSO DA LOJA (shop.ianaTimezone), não no do computador de quem edita. O valor é
// sempre ISO UTC (o mesmo formato de startsAt/endsAt da Shopify) ou "" para vazio.
import { useState, useMemo, useCallback, useId } from "react";
import {
  Popover,
  DatePicker,
  Select,
  Button,
  InlineStack,
  BlockStack,
  Text,
  Box,
  Labelled,
} from "@shopify/polaris";

const pad = (n) => String(n).padStart(2, "0");

// Data/hora "de parede" de um instante no fuso `tz`.
function wallParts(ms, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
  };
}

// Diferença (ms) entre o relógio do fuso e o UTC naquele instante.
function tzOffset(ms, tz) {
  const w = wallParts(ms, tz);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(ms / 60000) * 60000;
}

// Data/hora de parede no fuso `tz` → ISO UTC.
export function wallToIso({ year, month, day, hour, minute }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let ms = guess - tzOffset(guess, tz);
  ms = guess - tzOffset(ms, tz); // 2ª passada acerta a virada de horário de verão
  return new Date(ms).toISOString();
}

export function isoToWall(iso, tz) {
  return wallParts(new Date(iso).getTime(), tz);
}

// "12/11/2026 às 23:59" no fuso da loja.
export function formatInTz(iso, tz) {
  if (!iso) return "";
  const w = isoToWall(iso, tz);
  return `${pad(w.day)}/${pad(w.month)}/${w.year} às ${pad(w.hour)}:${pad(w.minute)}`;
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({
  label: `${pad(h)}h`,
  value: String(h),
}));
const MINUTE_OPTIONS = [
  ...Array.from({ length: 12 }, (_, i) => ({ label: pad(i * 5), value: String(i * 5) })),
  { label: "59", value: "59" },
];

export default function DateTimeField({
  label,
  value,
  onChange,
  timeZone,
  defaultTime = { hour: 0, minute: 0 },
  helpText,
  error,
  placeholder = "Selecionar data e hora",
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const wall = useMemo(() => (value ? isoToWall(value, timeZone) : null), [value, timeZone]);

  // Mês mostrado no calendário: o do valor, ou o atual (no fuso da loja).
  const base = wall ?? isoToWall(new Date().toISOString(), timeZone);
  const [view, setView] = useState({ month: base.month - 1, year: base.year });

  const emit = useCallback(
    (next) => onChange(wallToIso(next, timeZone)),
    [onChange, timeZone]
  );

  const toggle = useCallback(() => {
    setOpen((o) => {
      if (!o) setView({ month: base.month - 1, year: base.year });
      return !o;
    });
  }, [base.month, base.year]);

  // DatePicker trabalha com Date "local do navegador"; usamos só ano/mês/dia dele.
  const selected = wall ? new Date(wall.year, wall.month - 1, wall.day) : undefined;

  const handleDate = useCallback(
    ({ start }) => {
      const time = wall ? { hour: wall.hour, minute: wall.minute } : defaultTime;
      emit({ year: start.getFullYear(), month: start.getMonth() + 1, day: start.getDate(), ...time });
    },
    [wall, defaultTime, emit]
  );

  const handleTime = useCallback(
    (field) => (v) => {
      const cur = wall ?? { ...base, ...defaultTime };
      emit({ ...cur, [field]: Number(v) });
    },
    [wall, base, defaultTime, emit]
  );

  const setToday = useCallback(
    (time) => {
      const t = isoToWall(new Date().toISOString(), timeZone);
      emit({ year: t.year, month: t.month, day: t.day, ...time });
    },
    [timeZone, emit]
  );

  // Minuto fora da lista (ex.: 12:07 vindo da Shopify) continua aparecendo.
  const minuteOptions =
    wall && !MINUTE_OPTIONS.some((o) => o.value === String(wall.minute))
      ? [...MINUTE_OPTIONS, { label: pad(wall.minute), value: String(wall.minute) }].sort(
          (a, b) => Number(a.value) - Number(b.value)
        )
      : MINUTE_OPTIONS;

  const activator = (
    <Button
      id={id}
      onClick={toggle}
      disclosure={open ? "up" : "down"}
      fullWidth
      textAlign="left"
    >
      {value ? formatInTz(value, timeZone) : placeholder}
    </Button>
  );

  return (
    <Labelled id={id} label={label} helpText={helpText} error={error}>
      <Popover
        active={open}
        activator={activator}
        onClose={() => setOpen(false)}
        preferredAlignment="left"
        fullWidth={false}
      >
        <Box padding="400" minWidth="300px">
          <BlockStack gap="400">
            <DatePicker
              month={view.month}
              year={view.year}
              onMonthChange={(month, year) => setView({ month, year })}
              selected={selected}
              onChange={handleDate}
              weekStartsOn={0}
            />
            <InlineStack gap="200" blockAlign="end" wrap={false}>
              <div style={{ flex: 1 }}>
                <Select
                  label="Hora"
                  options={HOUR_OPTIONS}
                  value={String(wall?.hour ?? defaultTime.hour)}
                  onChange={handleTime("hour")}
                />
              </div>
              <div style={{ flex: 1 }}>
                <Select
                  label="Minuto"
                  options={minuteOptions}
                  value={String(wall?.minute ?? defaultTime.minute)}
                  onChange={handleTime("minute")}
                />
              </div>
            </InlineStack>
            <Text as="p" variant="bodySm" tone="subdued">
              Horário da loja ({timeZone}).
            </Text>
            <InlineStack align="space-between">
              <InlineStack gap="200">
                <Button variant="plain" onClick={() => setToday(defaultTime)}>
                  Hoje
                </Button>
                <Button variant="plain" onClick={() => setToday({ hour: 23, minute: 59 })}>
                  Hoje 23:59
                </Button>
              </InlineStack>
              <InlineStack gap="200">
                <Button
                  variant="plain"
                  tone="critical"
                  onClick={() => {
                    onChange("");
                    setOpen(false);
                  }}
                  disabled={!value}
                >
                  Limpar
                </Button>
                <Button variant="primary" size="slim" onClick={() => setOpen(false)}>
                  OK
                </Button>
              </InlineStack>
            </InlineStack>
          </BlockStack>
        </Box>
      </Popover>
    </Labelled>
  );
}
