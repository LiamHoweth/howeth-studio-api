// Backend parity fixture generator (scratch only). Drives the real Unity core (CareerSession, WeeklySimulator,
// CareerPerkProgression, CareerLifecycle) to produce rules 2026.6/2026.7 snapshots, and records the C# legacy score
// for each, so the backend's scoring can be checked against the C# formula byte for byte.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using Elevenward.Core.Career;
using Elevenward.Core.Compat;
using Elevenward.Core.Model;
using Elevenward.Core.Perks;
using Elevenward.Core.Simulation;
using Elevenward.Core.Tests.Career;
using Elevenward.Core.World;

namespace FixtureGen
{
    public static class Program
    {
        static readonly List<string> Lines = new List<string>();
        static int _goalSeq;

        public static int Main(string[] args)
        {
            string output = args.Length > 0 ? args[0] : "unity-rules-2026.6-2026.7.jsonl.gz";
            var scenarios = new (string name, Archetype archetype, Difficulty difficulty, long seed, int steps, bool retire, bool big)[]
            {
                ("striker-poacher-professional", Archetype.Poacher, Difficulty.Professional, 0x1a2b3c, 140, false, true),
                ("winger-inverted-story", Archetype.InvertedWinger, Difficulty.Story, 0x7fffffff, 90, false, false),
                ("midfielder-playmaker-worldclass", Archetype.Playmaker, Difficulty.WorldClass, 0x10, 90, false, true),
                ("defender-stopper-professional", Archetype.Stopper, Difficulty.Professional, 0x2c, 90, false, false),
                ("striker-complete-retired", Archetype.CompleteForward, Difficulty.Professional, 0x5eed, 2000, true, true),
            };
            foreach (var s in scenarios) RunNew(s.name, s.archetype, s.difficulty, s.seed, s.steps, s.retire, s.big);
            RunUpgrade();
            using (var file = File.Create(output))
            using (var gzip = new GZipStream(file, CompressionLevel.SmallestSize))
            using (var writer = new StreamWriter(gzip, new UTF8Encoding(false)))
            {
                foreach (var line in Lines) writer.Write(line + "\n");
            }
            Console.WriteLine("wrote " + Lines.Count + " fixtures to " + output);
            return 0;
        }

        // Past dates: the cloud refuses snapshots saved more than a day in the future.
        static readonly DartDateTime Start = DartDateTime.Utc(2020, 1, 6, 12);
        static DartDateTime Day(int n) => Start.AddDays(n);

        static void RunNew(string name, Archetype archetype, Difficulty difficulty, long seed, int steps, bool retire, bool big)
        {
            var session = new CareerSession(CareerTestData.Catalog, CareerTestData.World);
            // Exactly CareerFlow.Create's id format: "career-" + lowercase hex of the seed.
            string careerId = "career-" + seed.ToString("x");
            session.Create(new CareerCreatorInput("Ada", "Okafor", archetype, "player_03", "england", "england-northstar-athletic",
                difficulty, CareerOrigins.Academy), seed, careerId, Start, CareerSnapshot.PerkRulesVersion);
            Drive(name, session, steps, retire, big, checkpoints: retire ? new int[0] : new[] { steps / 3, steps });
        }

        static void RunUpgrade()
        {
            var start = CareerSnapshot.Decode(CareerTestData.DartSave("2026.5", "s2w7").Json);
            var session = new CareerSession(CareerTestData.Catalog, CareerTestData.World);
            session.Open(start);
            Drive("dart-2026.5-upgraded-to-2026.6", session, 12, false, false, checkpoints: new[] { 12 });
        }

        static void Drive(string name, CareerSession session, int steps, bool retire, bool big, int[] checkpoints)
        {
            int played = 0, shootouts = 0, perks = 0;
            bool bigDone = !big;
            for (int step = 1; step <= steps; step++)
            {
                var s = session.Snapshot;
                if (s.Retired) break;
                var now = Day(step);
                if (CareerPerkProgression.Enabled(s))
                {
                    foreach (var node in CareerPerkCatalog.For(s.Player.Archetype))
                    {
                        if (!CareerPerkProgression.CanUnlock(s, node.Id)) continue;
                        session.Open(CareerPerkProgression.Unlock(s, node.Id, now));
                        perks++;
                        s = session.Snapshot;
                        break;
                    }
                }
                var pending = session.PendingEvent;
                if (pending != null)
                {
                    var choice = pending.Choices[step % pending.Choices.Count];
                    try { session.ResolveEvent(choice, now); }
                    catch (InvalidOperationException) { session.ResolveEvent(pending.Choices[0], now); }
                }
                else if (s.Phase == CareerPhase.Offseason)
                {
                    if (retire && (CareerLifecycle.CanChooseRetirement(s) || CareerLifecycle.MustRetire(s)))
                    {
                        session.Open(CareerLifecycle.RetireCareer(s, now));
                        break;
                    }
                    var choices = session.OffseasonOffers();
                    ContractOffer offer = choices.CanStay ? null : choices.Renewal ?? (choices.Offers.Count > 0 ? choices.Offers[0] : null);
                    session.CompleteOffseason(offer, now);
                }
                else if (session.HasCallUp)
                {
                    session.DecideCallUp(true, now);
                }
                else if (session.Opponent == null)
                {
                    throw new InvalidOperationException(name + ": no opponent in phase " + s.Phase.Name());
                }
                else
                {
                    var mode = step % 3 == 0 ? WeekMode.WholeMatch : step % 3 == 1 ? WeekMode.KeyMoments : WeekMode.Instant;
                    var week = mode == WeekMode.Instant ? null : FindWeek(session, mode);
                    if (week == null && mode != WeekMode.Instant && mode == WeekMode.WholeMatch) week = FindWeek(session, mode = WeekMode.KeyMoments);
                    if (week == null)
                    {
                        var choice = new WeeklyChoice(ModelEnums.PlayerAttributeValues[step % 8], (TrainingIntensity)(step % 3),
                            (SpotlightApproach)(step % 3));
                        session.AdvanceInstant(choice, null, now);
                    }
                    else
                    {
                        bool knockout = PlayedMatchRules.IsKnockoutFixture(session.Snapshot.UsesPlayedMatchRules
                            ? session.Snapshot : session.Snapshot.UpgradeToPlayedMatchRules(), session.Opponent);
                        bool makeBig = !bigDone && !knockout && mode == WeekMode.WholeMatch;
                        var match = Build(session, mode == WeekMode.KeyMoments ? PlayedMatchMode.KeyMoments : PlayedMatchMode.Whole,
                            knockout, makeBig, step);
                        session.AdvancePlayed(week.Value.Key, week.Value.Value, match, now);
                        played++;
                        if (knockout) shootouts++;
                        if (makeBig) bigDone = true;
                    }
                }
                if (Array.IndexOf(checkpoints, step) >= 0) Emit(name + "@" + step, session.Snapshot, played, shootouts, perks);
            }
            if (retire)
            {
                if (!session.Snapshot.Retired) throw new InvalidOperationException(name + " did not retire in " + steps + " steps");
                Emit(name, session.Snapshot, played, shootouts, perks);
            }
        }

        static KeyValuePair<PlayerAttribute, TrainingIntensity>? FindWeek(CareerSession session, WeekMode mode)
        {
            foreach (var focus in ModelEnums.PlayerAttributeValues)
                foreach (var intensity in ModelEnums.TrainingIntensityValues)
                    if (session.AvailableModes(focus, intensity).Has(mode))
                        return new KeyValuePair<PlayerAttribute, TrainingIntensity>(focus, intensity);
            return null;
        }

        static PlayedMatch Build(CareerSession session, PlayedMatchMode mode, bool knockout, bool big, int step)
        {
            int team, against, goals, assists, shots, sot;
            var decision = FixtureDecision.Regulation;
            bool shootoutWon = false;
            if (big)
            {
                team = 12; against = 2; goals = 9; assists = 3; shots = 41; sot = 26;
            }
            else if (knockout)
            {
                team = 1; against = 1; goals = step % 2; assists = 0; shots = 9; sot = 4;
                decision = FixtureDecision.Penalties; shootoutWon = step % 4 != 1;
            }
            else
            {
                team = step % 4; against = (step / 4) % 3; goals = Math.Min(team, step % 3); assists = team - goals > 0 ? 1 : 0;
                shots = 6 + step % 9; sot = 2 + step % 4;
            }
            var line = new PlayerMatchStats
            {
                Position = session.Snapshot.Player.Position, SecondsPlayed = mode == PlayedMatchMode.KeyMoments ? 900 : 5400,
                Goals = goals, Assists = assists, Shots = Math.Max(goals, big ? 14 : 2), ShotsOnTarget = Math.Max(goals, big ? 11 : 1),
                PassesAttempted = big ? 60 : 25, PassesCompleted = big ? 55 : 20, KeyPasses = big ? 7 : step % 3,
                DribblesWon = big ? 6 : step % 2, TacklesAttempted = big ? 12 : 3, TacklesWon = big ? 9 : 1,
                Interceptions = big ? 5 : step % 2, PossessionsLost = 4, MomentsWon = mode == PlayedMatchMode.KeyMoments ? 2 : 0,
            };
            var minutes = new List<PlayedGoal>();
            // Opponents score first in some matches so comeback and momentum metrics vary.
            for (int i = 0; i < against; i++) minutes.Add(new PlayedGoal(10 + i * 7, false));
            for (int i = 0; i < team; i++) minutes.Add(new PlayedGoal(Math.Min(118, 20 + i * 6 + (_goalSeq++ % 5)), true));
            minutes.Sort((a, b) => a.Minute.CompareTo(b.Minute));
            return session.BuildPlayedMatch(mode, line, team, against, decision, shootoutWon, 40 + step % 30, shots, sot, minutes,
                playerOfTheMatch: big || step % 5 == 0);
        }

        static void Emit(string name, CareerSnapshot snapshot, int played, int shootouts, int perks)
        {
            var verdict = CareerLifecycle.CalculateLegacyVerdict(snapshot);
            int journalPlayed = 0;
            foreach (var entry in snapshot.MatchJournal)
                if (entry.ToJson()["metrics"] is JsonMap metrics && metrics.ContainsKey("mode")) journalPlayed++;
            CareerPerkProgression.TryRead(snapshot, out var perkState);
            var row = new Dictionary<string, object>
            {
                ["name"] = name,
                ["rulesVersion"] = snapshot.RulesVersion,
                ["careerId"] = snapshot.CareerId,
                ["position"] = snapshot.Player.Position.Name(),
                ["retired"] = snapshot.Retired,
                ["expectedLegacyScore"] = verdict.Score,
                ["expectedOverall"] = snapshot.Player.Overall,
                ["playedWeeks"] = played,
                ["shootouts"] = shootouts,
                ["perkUnlocks"] = perks,
                ["perkFlag"] = snapshot.StoryFlags.GetOrNull(CareerPerkProgression.FlagKey),
                ["perkSpent"] = perkState?.Spent ?? 0,
                ["journalPlayedEntries"] = journalPlayed,
                ["snapshotJson"] = snapshot.Encode(),
            };
            Lines.Add(JsonSerializer.Serialize(row));
            Console.WriteLine(name + ": rules " + snapshot.RulesVersion + ", season " + snapshot.Season + ", apps " +
                              snapshot.Player.Appearances + ", goals " + snapshot.Player.Goals + ", played " + played + ", shootouts " +
                              shootouts + ", perks " + perks + ", journal played " + journalPlayed + ", score " + verdict.Score +
                              ", bytes " + snapshot.Encode().Length);
        }
    }
}
