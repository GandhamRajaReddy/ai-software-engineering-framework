package asef;

import static org.junit.jupiter.api.Assertions.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {"server.address=127.0.0.1", "spring.main.banner-mode=off"})
class ReservationTest {
    @Autowired JdbcTemplate db;
    @Autowired BookingController controller;
    @LocalServerPort int port;
    private boolean created;

    @BeforeEach void seed() {
        db.execute("CREATE TABLE asef_booking (owner text PRIMARY KEY, reserved boolean NOT NULL)");
        created = true;
        db.update("INSERT INTO asef_booking VALUES ('buyer',false),('other',false)");
    }

    @AfterEach void clean() {
        if (created) db.execute("DROP TABLE asef_booking");
    }

    private int book(String owner, boolean authenticated) throws Exception {
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/booking/" + owner))
            .timeout(Duration.ofSeconds(5)).POST(HttpRequest.BodyPublishers.noBody());
        if (authenticated) request.header("Authorization", "Bearer " + controller.session());
        try (var client = HttpClient.newHttpClient()) {
            return client.send(request.build(), HttpResponse.BodyHandlers.discarding()).statusCode();
        }
    }

    private void check(boolean reserved) {
        assertEquals(List.of(reserved, false),
            db.queryForList("SELECT reserved FROM asef_booking ORDER BY owner", Boolean.class));
    }

    @Test void rejectsAnonymous() throws Exception {
        assertEquals(401, book("buyer", false));
        check(false);
    }

    @Test void rejectsWrongOwner() throws Exception {
        assertEquals(403, book("other", true));
        check(false);
    }

    @Test void commitsOnce() throws Exception {
        assertEquals(201, book("buyer", true));
        check(true);
        assertEquals(409, book("buyer", true));
        check(true);
    }
}
