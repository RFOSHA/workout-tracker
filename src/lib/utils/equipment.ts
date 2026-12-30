// Equipment vocabulary shared by the AI coach's output schema and the server-side check
// that every exercise in a plan can be done with what the user has.
//
// Each exercise is checked two ways: the equipment the model says it needs, and the
// equipment its NAME implies (requirementsForName). The second check is independent of
// the model, so a mislabelled "Lat Pulldown" can't slip into a dumbbell-only plan.

export const EQUIPMENT = {
    barbell: 'Barbell',
    ez_bar: 'EZ bar',
    trap_bar: 'Trap bar',
    rack: 'Squat rack',
    bench: 'Bench',
    dumbbells: 'Dumbbells',
    kettlebells: 'Kettlebells',
    bands: 'Resistance bands',
    pull_up_bar: 'Pull-up bar',
    dip_station: 'Dip station',
    suspension_trainer: 'TRX / rings',
    landmine: 'Landmine',
    ab_wheel: 'Ab wheel',
    cable_machine: 'Cable machine',
    lat_pulldown: 'Lat pulldown',
    smith_machine: 'Smith machine',
    leg_press: 'Leg press',
    hack_squat: 'Hack squat machine',
    leg_extension: 'Leg extension',
    leg_curl: 'Leg curl',
    calf_machine: 'Calf machine',
    chest_press_machine: 'Chest press machine',
    shoulder_press_machine: 'Shoulder press machine',
    row_machine: 'Row machine',
    pec_deck: 'Pec deck',
    back_extension: 'Back extension bench',
    other_machine: 'Other machines'
} as const;

export type EquipmentId = keyof typeof EQUIPMENT;
export const EQUIPMENT_IDS = Object.keys(EQUIPMENT) as EquipmentId[];

export interface EquipmentProfile {
    /** full_gym = everything except `unavailable`; limited = only `available`; unknown = user hasn't said. */
    access: 'unknown' | 'full_gym' | 'limited' | 'bodyweight_only';
    available: EquipmentId[];
    unavailable: EquipmentId[];
    /** Heaviest load the user has, e.g. "dumbbells up to 50 lb". */
    limits: { equipment: EquipmentId; maxLb: number }[];
}

/** The set of usable equipment, or null when we don't know what the user has. */
export function usableEquipment(p: EquipmentProfile): Set<EquipmentId> | null {
    if (p.access === 'unknown') {
        // "My gym has no leg press" still rules things out even without a full list
        if (!p.unavailable.length) return null;
        return new Set(EQUIPMENT_IDS.filter(id => !p.unavailable.includes(id)));
    }
    if (p.access === 'full_gym') return new Set(EQUIPMENT_IDS.filter(id => !p.unavailable.includes(id)));
    if (p.access === 'bodyweight_only') return new Set();
    return new Set(p.available.filter(id => !p.unavailable.includes(id)));
}

type Needs = EquipmentId[];

const FREE_WEIGHTS: Needs[] = [['dumbbells'], ['barbell'], ['ez_bar'], ['kettlebells'], ['bands'], ['cable_machine']];

// Machines and stations whose name alone settles what's needed. First match wins.
const STATIONS: [RegExp, Needs[]][] = [
    [/leg press/, [['leg_press']]],
    [/hack squat|pendulum squat|belt squat/, [['hack_squat'], ['other_machine']]],
    [/pec dec|reverse pec/, [['pec_deck']]],
    [/pull ?down/, [['lat_pulldown'], ['cable_machine']]],
    [/face pull|push ?down|press ?down|pull ?through|woodchop|wood chop|pallof/, [['cable_machine'], ['bands']]],
    [/cross ?over(?! step)/, [['cable_machine']]],
    [/assisted (pull|chin|dip)/, [['other_machine'], ['pull_up_bar', 'bands'], ['dip_station', 'bands']]],
    [/leg extension/, [['leg_extension']]],
    [/(leg|hamstring) curl/, [['leg_curl']]],
    [/(back|hyper) ?extension|hyperextension|roman chair/, [['back_extension']]],
    [/ab wheel|ab roll|rollout/, [['ab_wheel'], ['suspension_trainer'], ['barbell']]],
    [/inverted row|body ?weight row|australian/, [['suspension_trainer'], ['barbell', 'rack'], ['smith_machine']]],
    [/(pull|chin|muscle) ?ups?\b|dead hang|hanging (leg|knee)|toes to bar/, [['pull_up_bar']]],
    [/bench dip|chair dip/, [[]]],
    [/\bdips?\b/, [['dip_station'], ['suspension_trainer']]],
    [/t ?bar row/, [['landmine', 'barbell'], ['row_machine']]],
    [/(hip|glute) (ab|ad)duct(ion|or) machine|adductor machine|abductor machine/, [['other_machine']]]
];

// What a named implement needs. Every one found in the name is required.
const IMPLEMENTS: [RegExp, EquipmentId][] = [
    [/\b(dumb ?bells?|dbs?)\b/, 'dumbbells'],
    [/\b(kettle ?bells?|kbs?)\b/, 'kettlebells'],
    [/\bcables?\b/, 'cable_machine'],
    [/\bsmith\b/, 'smith_machine'],
    [/\b(resistance )?band(s|ed)?\b/, 'bands'],
    [/\be ?z\b/, 'ez_bar'],
    [/\b(trap|hex) bar\b/, 'trap_bar'],
    [/\blandmine\b/, 'landmine'],
    [/\b(trx|rings?|suspension)\b/, 'suspension_trainer'],
    [/\b(barbell|bb)\b/, 'barbell']
];

const MACHINES: [RegExp, EquipmentId][] = [
    [/shoulder|overhead|military/, 'shoulder_press_machine'],
    [/chest|bench|incline|decline/, 'chest_press_machine'],
    [/row/, 'row_machine'],
    [/fly|flye/, 'pec_deck'],
    [/calf/, 'calf_machine']
];

// Common lifts whose bare name implies equipment. First match wins.
const LIFTS: [RegExp, Needs[]][] = [
    [/push ?ups?|press ?ups?|plank|crunch|sit ?up|dead bug|bird dog|air squat|body ?weight|wall sit|glute bridge|nordic|pistol|mountain climber|hollow|side bridge|superman|leg raise|burpee|sissy|copenhagen|slider|sliding|flutter|russian twist/, [[]]],
    [/floor press/, [['barbell'], ['dumbbells'], ['kettlebells']]],
    [/skull ?crusher|lying tricep/, FREE_WEIGHTS],
    [/close grip bench|bench press|(incline|decline|flat|chest) press/, [['barbell', 'bench'], ['smith_machine', 'bench'], ['chest_press_machine']]],
    [/goblet/, [['dumbbells'], ['kettlebells']]],
    [/zercher/, [['barbell']]],
    [/split squat|lunge|step ?up/, [[]]],
    [/squat/, [['barbell', 'rack'], ['smith_machine']]],
    [/romanian|\brdl\b|stiff leg|hip thrust|good morning/, [['barbell'], ['dumbbells'], ['kettlebells'], ['smith_machine'], ['trap_bar']]],
    [/dead ?lift|rack pull/, [['barbell'], ['trap_bar']]],
    [/pendlay|yates/, [['barbell']]],
    [/arnold/, [['dumbbells']]],
    [/swing|turkish/, [['kettlebells'], ['dumbbells']]],
    [/overhead press|military press|shoulder press|push press|\bohp\b/, [['barbell'], ['dumbbells'], ['kettlebells'], ['smith_machine'], ['shoulder_press_machine']]],
    [/calf raise/, [[]]],
    [/seated row|low row/, [['cable_machine'], ['row_machine'], ['bands']]],
    [/chest supported row|seal row/, [['dumbbells', 'bench'], ['barbell', 'bench'], ['row_machine']]],
    [/fly|flye/, [['dumbbells'], ['cable_machine'], ['pec_deck'], ['bands']]],
    [/lateral raise|front raise|rear delt|shrug|curl|kick ?back|tricep|upright row|pull ?over|\brow\b/, [...FREE_WEIGHTS, ['trap_bar'], ['other_machine']]]
];

const clean = (name: string) => name.toLowerCase().replace(/[-–—_/]/g, ' ').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

/**
 * What an exercise's name says it needs, as alternatives: any ONE of the returned lists
 * is enough, and `[[]]` means no equipment. Returns null when the name isn't recognised.
 */
export function requirementsForName(name: string): Needs[] | null {
    const n = clean(name);
    const implementIds = IMPLEMENTS.filter(([re]) => re.test(n)).map(([, id]) => id);

    if (implementIds.length) {
        // A named implement overrides the usual station ("Dumbbell Leg Curl", "Band Pulldown"),
        // except where the station is still needed as well.
        const needs = new Set<EquipmentId>(implementIds);
        if (needs.has('landmine')) needs.add('barbell');
        const usesFreeWeight = ['dumbbells', 'barbell', 'ez_bar', 'kettlebells', 'smith_machine'].some(i => needs.has(i as EquipmentId));
        if (usesFreeWeight && /bench press|incline|decline|preacher|chest supported|seal row/.test(n)) needs.add('bench');
        if (needs.has('barbell') && /squat/.test(n) && !/zercher|hack|split|landmine/.test(n) && !needs.has('landmine')) needs.add('rack');
        if (/(pull|chin) ?ups?\b/.test(n)) needs.add('pull_up_bar');
        if (/leg press/.test(n)) needs.add('leg_press');
        return [[...needs]];
    }
    if (/\bmachine\b/.test(n)) {
        const station = STATIONS.find(([re]) => re.test(n));
        if (station) return station[1];
        const m = MACHINES.find(([re]) => re.test(n));
        return m ? [[m[1]], ['other_machine']] : [['other_machine']];
    }
    return STATIONS.find(([re]) => re.test(n))?.[1] ?? LIFTS.find(([re]) => re.test(n))?.[1] ?? null;
}

export interface EquipmentProblem {
    name: string;
    message: string;
}

const label = (ids: Iterable<EquipmentId>) => [...ids].map(id => EQUIPMENT[id]?.toLowerCase() ?? id).join(' + ');

/** Every exercise in the plan that can't be done with the user's equipment (empty = all doable). */
export function findEquipmentProblems(
    exercisesPerType: Record<string, any[]>,
    profile: EquipmentProfile
): EquipmentProblem[] {
    const usable = usableEquipment(profile);
    const out = new Map<string, EquipmentProblem>();

    for (const ex of Object.values(exercisesPerType ?? {}).flat()) {
        if (!ex?.name || out.has(ex.name)) continue;
        const declared = (Array.isArray(ex.equipment) ? ex.equipment : []) as EquipmentId[];
        const byName = requirementsForName(ex.name);

        if (usable) {
            const missing = declared.filter(id => !usable.has(id));
            if (missing.length) {
                out.set(ex.name, { name: ex.name, message: `${ex.name} needs ${label(missing)}, which isn't available` });
                continue;
            }
            if (byName && !byName.some(needs => needs.every(id => usable.has(id)))) {
                out.set(ex.name, { name: ex.name, message: `${ex.name} needs ${byName.map(label).join(' or ')}, which isn't available` });
                continue;
            }
        }

        const implied = byName?.length === 1 ? byName[0] : [];
        for (const { equipment, maxLb } of profile.limits) {
            if (maxLb > 0 && ex.startWeight > maxLb && (declared.includes(equipment) || implied.includes(equipment))) {
                out.set(ex.name, { name: ex.name, message: `${ex.name} starts at ${ex.startWeight} lb but the ${label([equipment])} only go up to ${maxLb} lb` });
            }
        }
    }
    return [...out.values()];
}
