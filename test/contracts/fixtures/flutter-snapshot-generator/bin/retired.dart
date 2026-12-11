import 'dart:convert';
import 'dart:io';

import 'package:elevenward_core/elevenward_core.dart';

void main(List<String> args) {
  const engine = CareerEngine();
  const weekly = WeeklySimulator();
  const worldSimulator = WorldSimulator();
  final world = buildLaunchWorld();
  final catalog = buildLatestContent();
  var snapshot = CareerSnapshot.newCareer(
    careerId: 'e8a5d347-8b2b-4b0e-9e11-5550887fb057',
    seed: 260525,
    updatedAt: DateTime.utc(2026, 1, 1),
    contentVersion: catalog.version,
    worldDefinition: world,
  );
  for (var iteration = 0; !snapshot.retired; iteration++) {
    if (iteration == 2500) throw StateError('Career did not reach retirement');
    final updatedAt = snapshot.updatedAt.add(const Duration(hours: 1));
    final event = engine.pendingEvent(snapshot, catalog);
    if (event != null) {
      snapshot = engine.applyEventChoice(
        snapshot: snapshot,
        event: event,
        choice: event.choices.firstWhere(
          (choice) => snapshot.player.money + choice.moneyDelta >= 0,
        ),
        updatedAt: updatedAt,
      );
    } else if (snapshot.phase == CareerPhase.offseason) {
      final retire = canChooseRetirement(snapshot);
      final needsTransfer =
          !retire &&
          snapshot.contract.seasonsRemaining <= 1 &&
          engine.renewalOffer(snapshot, definition: world) == null;
      snapshot = engine.completeOffseason(
        snapshot,
        retire: retire,
        acceptedOffer: needsTransfer
            ? engine.contractOffers(snapshot, definition: world).first
            : null,
        definition: world,
        updatedAt: updatedAt,
      );
    } else if (snapshot.phase == CareerPhase.internationalCallup) {
      snapshot = engine.decideNationalTeamCallUp(
        snapshot: snapshot,
        accept: false,
        updatedAt: updatedAt,
        definition: world,
      );
    } else {
      snapshot = weekly
          .advance(
            snapshot: snapshot,
            choice: const WeeklyChoice(
              focus: PlayerAttribute.finishing,
              intensity: TrainingIntensity.balanced,
              spotlightApproach: SpotlightApproach.safe,
            ),
            opponent: worldSimulator.opponentFor(snapshot, definition: world),
            updatedAt: updatedAt,
            definition: world,
            catalog: catalog,
          )
          .snapshot;
    }
  }
  File(args.single).writeAsStringSync(
    '${jsonEncode({'name': 'flutter-retired', 'snapshot': snapshot.toJson()})}\n',
  );
}
