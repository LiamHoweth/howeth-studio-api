// Writes real Flutter 1.2.0 career snapshots (elevenward_core at caaabc4, the 1.2.0 release) for the
// pre-deploy contract suite (docs/ELEVENWARD_PREDEPLOY_CONTRACTS.md). Each line is
// {"name", "snapshot"} where snapshot is CareerSnapshot.toJson() exactly as the 1.2.0 app uploads it.
// Regenerate: see ../flutter-1.2.0-snapshots.manifest.json.
import 'dart:convert';
import 'dart:io';

import 'package:elevenward_core/elevenward_core.dart';

void main(List<String> args) {
  const weekly = WeeklySimulator();
  const worldSimulator = WorldSimulator();
  final out = <String>[];
  void emit(String name, CareerSnapshot snapshot) =>
      out.add(jsonEncode({'name': name, 'snapshot': snapshot.toJson()}));

  final careers = <String, CareerSnapshot>{
    'flutter-a': CareerSnapshot.newCareer(
      careerId: '6f1c2a4e-3b5d-4c7e-9a1b-2c3d4e5f6a7b',
      seed: 424242,
      updatedAt: DateTime.utc(2026, 11, 1, 12),
    ),
    'flutter-b': CareerSnapshot.newCareer(
      careerId: '0b9e8d7c-6a5f-4e3d-8c2b-1a0f9e8d7c6b',
      seed: 777001,
      updatedAt: DateTime.utc(2026, 11, 2, 9),
    ),
  };
  for (final entry in careers.entries) {
    var snapshot = entry.value;
    emit('${entry.key}@0', snapshot);
    for (var week = 0; week < 3 && snapshot.pendingEventId == null && snapshot.phase == CareerPhase.inSeason; week++) {
      snapshot = weekly
          .advance(
            snapshot: snapshot,
            choice: const WeeklyChoice(
              focus: PlayerAttribute.finishing,
              intensity: TrainingIntensity.balanced,
              spotlightApproach: SpotlightApproach.safe,
            ),
            opponent: worldSimulator.opponentFor(snapshot),
            updatedAt: snapshot.updatedAt.add(const Duration(days: 7)),
          )
          .snapshot;
    }
    emit('${entry.key}@${snapshot.revision}', snapshot);
  }
  File(args.single).writeAsStringSync('${out.join('\n')}\n');
}
